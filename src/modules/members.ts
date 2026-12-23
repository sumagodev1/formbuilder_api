import { z } from 'zod';
import { config } from '../config';
import { one, rows, type Db } from '../db/pool';
import { Api } from '../http/api';
import type { StaffContext } from '../http/auth';
import { AppError, describeDependencies } from '../http/errors';
import { created, ok } from '../http/respond';
import { activeAdminCount, addMember, checkUserLimit, issueUserToken, membersOf, acceptUrl, resetUrl } from '../identity/users';
import { clearMfa, endProjectSessions, isProjectAdmin, SESSION_END } from '../identity/security';
import { listQuery, offset, pageMeta, contains } from '../lib/paging';
import { passwordMatches, passwordSchema } from '../lib/passwords';
import { email, enteredPassword, idParams, text, uuid } from '../lib/text';
import { deviceOf } from '../lib/user-agent';
import { withSystem } from '../db/pool';
import { FIELD_LEVELS, isPermission, PERMISSIONS } from '../rbac/permissions';
import { audit, staffActor } from '../services/audit';
import { sendMail, systemMail } from '../services/mailer';
import { optionalRichText } from '../lib/rich-html';

/*
 * Members and roles of the active project. A project's administrators manage only their own project's memberships and
 * roles (every query runs in the project's tenant transaction). Safeguards:
 *  - no privilege escalation: a member who is not a Project Administrator with full access (a Project Administrator
 *    with an admin role of the Super Admin included) can only create, change or assign roles whose permissions they
 *    hold themselves, never the Project Administrator role, and cannot act on a Project Administrator; one with full
 *    access cannot grant what the Super Admin took out of Full access; nobody changes their own roles;
 *  - a Project Administrator's account (password, two-factor authentication) is the Super Admin's to manage;
 *  - the last active Project Administrator cannot be removed, deactivated or lose the role;
 *  - an assigned role cannot be deleted; a member with active assignments cannot be removed (deactivate instead).
 */
export const membersApi = new Api('Members & roles');
const api = membersApi;

const roleIds = z.array(uuid('Role')).max(20);

async function rolesOfProject(db: Db, ids: string[]) {
  if (!ids.length) return [];
  return rows<{ id: string; name: string; system_key: string | null; perms: string[] }>(
    `SELECT r.id, r.name, r.system_key, array_remove(array_agg(rp.permission_key), NULL) AS perms
     FROM roles r LEFT JOIN role_permissions rp ON rp.role_id = r.id WHERE r.id = ANY($1::uuid[]) GROUP BY r.id`,
    [ids],
    db,
  );
}

/* A Project Administrator whom no admin role of the Super Admin limits: may give any role and act on other administrators. */
const fullAdmin = (staff: StaffContext) => staff.access.isProjectAdmin && !staff.adminLimited;

/*
 * Which of these permissions the member may not give. With Full access only what the Super Admin took out of it (what the
 * project's plan leaves out may be given: it grants nothing until the plan has it); otherwise whatever they lack.
 */
const notTheirs = (staff: StaffContext, permissions: string[]) => permissions.filter((p) => (fullAdmin(staff) ? staff.adminWithheld.has(p) : !staff.access.can(p)));

/* The roles may be given by this member: they exist in this project and grant nothing the member does not have. */
async function assertAssignable(db: Db, staff: StaffContext, ids: string[]) {
  const found = await rolesOfProject(db, ids);
  if (found.length !== new Set(ids).size) throw AppError.validation([{ field: 'body.roleIds', message: 'Unknown role' }]);
  for (const r of found) {
    if (r.system_key === 'project_admin') {
      /* Another administrator with full access has the same limits as this one. */
      if (fullAdmin(staff)) continue;
      throw AppError.forbidden(staff.access.isProjectAdmin ? 'Only a Project Administrator with full access can make someone a Project Administrator.' : 'Only a Project Administrator can make someone a Project Administrator.');
    }
    if (notTheirs(staff, r.perms).length) throw AppError.forbidden(`You cannot give the role "${r.name}": it has permissions you do not have.`);
  }
  return found;
}

async function membership(db: Db, id: string) {
  const m = await one<{ id: string; user_id: string; status: string; email: string; name: string; user_status: string }>(
    `SELECT m.id, m.user_id, m.status, u.email, u.name, u.status AS user_status FROM project_memberships m JOIN users u ON u.id = m.user_id WHERE m.id = $1 FOR UPDATE OF m`,
    [id],
    db,
  );
  if (!m) throw AppError.notFound('Member not found');
  return m;
}

const isAdminMembership = async (db: Db, membershipId: string) =>
  !!(await one(
    `SELECT 1 FROM membership_roles mr JOIN roles r ON r.id = mr.role_id WHERE mr.membership_id = $1 AND r.system_key = 'project_admin'`,
    [membershipId],
    db,
  ));

const LAST_ADMIN = 'The project must keep at least one active Project Administrator.';

api.get('/manage/members', { auth: 'staff', permission: 'users.view', summary: 'Members of the project' }, async ({ db, staff }) =>
  ok(await membersOf(db, staff.project.id)),
);

api.post(
  '/manage/members',
  {
    auth: 'staff',
    permission: 'users.invite',
    summary: 'Invite a member (or add an existing account)',
    status: 201,
    body: z
      .object({
        name: text('Name', 150),
        email,
        mode: z.enum(['invite', 'password']).default('invite'),
        password: passwordSchema.optional(),
        roleIds: roleIds.min(1, 'Choose at least one role'),
      })
      .strict(),
  },
  async ({ db, staff, body, req }) => {
    await assertAssignable(db, staff, body.roleIds);
    const m = await addMember(db, staff.project.id, staff.project.name, body, body.roleIds, staff.id);
    await audit(db, req, {
      projectId: staff.project.id,
      action: 'member.invited',
      resource: 'membership',
      resourceId: m.membershipId,
      actor: staffActor(staff),
      details: { userId: m.userId, roleIds: body.roleIds, mode: body.mode, existingUser: !m.created },
    });
    return created({ membershipId: m.membershipId, userId: m.userId, existingUser: !m.created, inviteUrl: m.inviteUrl }, 'Member added');
  },
);

api.patch(
  '/manage/members/:id',
  {
    auth: 'staff',
    permission: 'users.edit',
    summary: "Change a member's roles",
    params: idParams,
    body: z.object({ roleIds: roleIds.min(1, 'Choose at least one role') }).strict(),
  },
  async ({ db, staff, params, body, req }) => {
    const m = await membership(db, params.id);
    if (m.id === staff.membershipId) throw AppError.forbidden('You cannot change your own roles. Ask another administrator.');
    const before = await rows<{ role_id: string }>(`SELECT role_id FROM membership_roles WHERE membership_id = $1`, [m.id], db);
    const beforeIds = before.map((r) => r.role_id);
    /* Taking a role away is changing it too: a member cannot remove roles they could not give. */
    const touched = [...new Set([...body.roleIds.filter((r) => !beforeIds.includes(r)), ...beforeIds.filter((r) => !body.roleIds.includes(r))])];
    await assertAssignable(db, staff, touched);
    await assertAssignable(db, staff, body.roleIds);
    const wasAdmin = await isAdminMembership(db, m.id);
    await db.query(`DELETE FROM membership_roles WHERE membership_id = $1`, [m.id]);
    for (const r of new Set(body.roleIds))
      await db.query(`INSERT INTO membership_roles (project_id, membership_id, role_id) VALUES ($1, $2, $3)`, [staff.project.id, m.id, r]);
    if (wasAdmin && !(await isAdminMembership(db, m.id)) && (await activeAdminCount(db, staff.project.id)) === 0) throw AppError.conflict(LAST_ADMIN);
    await audit(db, req, {
      projectId: staff.project.id,
      action: 'member.roles_changed',
      resource: 'membership',
      resourceId: m.id,
      actor: staffActor(staff),
      details: { userId: m.user_id, before: beforeIds, after: body.roleIds },
    });
    return ok(null, 'Roles saved');
  },
);

api.post(
  '/manage/members/:id/status',
  {
    auth: 'staff',
    permission: 'users.deactivate',
    summary: 'Activate or deactivate a membership (effective for open sessions at once)',
    params: idParams,
    body: z.object({ status: z.enum(['ACTIVE', 'INACTIVE']) }).strict(),
  },
  async ({ db, staff, params, body, req }) => {
    const m = await membership(db, params.id);
    if (body.status === 'INACTIVE') {
      if (m.id === staff.membershipId) throw AppError.conflict('You cannot deactivate yourself.');
      if ((await isAdminMembership(db, m.id)) && (await activeAdminCount(db, staff.project.id, m.id)) === 0) throw AppError.conflict(LAST_ADMIN);
      if (!fullAdmin(staff) && (await isAdminMembership(db, m.id)))
        throw AppError.forbidden('Only a Project Administrator with full access can deactivate a Project Administrator.');
    }
    /* Activating someone takes a place of the user limit. */
    if (body.status === 'ACTIVE' && m.status !== 'ACTIVE') await checkUserLimit(db, staff.project.id);
    await db.query(`UPDATE project_memberships SET status = $2 WHERE id = $1`, [m.id, body.status]);
    /* Their sessions in this project end at once (their other projects are not this project's to end). */
    if (body.status === 'INACTIVE') await endProjectSessions(db, m.user_id, staff.project.id, SESSION_END.ACCESS_REMOVED);
    await audit(db, req, {
      projectId: staff.project.id,
      action: body.status === 'ACTIVE' ? 'member.activated' : 'member.deactivated',
      resource: 'membership',
      resourceId: m.id,
      actor: staffActor(staff),
      details: { userId: m.user_id },
    });
    return ok(null, body.status === 'ACTIVE' ? 'Member activated' : 'Member deactivated');
  },
);

api.post('/manage/members/:id/resend', { auth: 'staff', permission: 'users.invite', summary: 'Send the invitation again', params: idParams }, async ({ db, staff, params, req }) => {
  const m = await membership(db, params.id);
  if (m.user_status !== 'INVITED') throw AppError.conflict('This member has already accepted the invitation.');
  const token = await issueUserToken(db, m.user_id, 'INVITE');
  const url = acceptUrl(token);
  db.afterCommit(() => sendMail(systemMail.invitation(m.email, m.name, staff.project.name, url)));
  await audit(db, req, { projectId: staff.project.id, action: 'member.invitation_resent', resource: 'membership', resourceId: m.id, actor: staffActor(staff) });
  return ok({ inviteUrl: !config.smtp.host ? url : null }, 'Invitation sent');
});

/* Removes the membership only: the person's identity and other projects stay as they are. */
api.delete('/manage/members/:id', { auth: 'staff', permission: 'users.remove', summary: 'Remove a member from the project', params: idParams }, async ({ db, staff, params, req }) => {
  const m = await membership(db, params.id);
  if (m.id === staff.membershipId) throw AppError.conflict('You cannot remove yourself.');
  const admin = await isAdminMembership(db, m.id);
  if (admin && !fullAdmin(staff)) throw AppError.forbidden('Only a Project Administrator with full access can remove a Project Administrator.');
  if (admin && (await activeAdminCount(db, staff.project.id, m.id)) === 0) throw AppError.conflict(LAST_ADMIN);
  const deps = [{ type: 'assigned applications', count: (await one<{ n: number }>(`SELECT count(*) AS n FROM application_assignments WHERE membership_id = $1`, [m.id], db))!.n }].filter((d) => d.count);
  if (deps.length)
    throw AppError.dependencies(`This member cannot be removed because they have ${describeDependencies(deps)}. Reassign them or deactivate the member instead.`, deps);
  await db.query(`DELETE FROM project_memberships WHERE id = $1`, [m.id]);
  await endProjectSessions(db, m.user_id, staff.project.id, SESSION_END.ACCESS_REMOVED);
  await audit(db, req, { projectId: staff.project.id, action: 'member.removed', resource: 'membership', resourceId: m.id, actor: staffActor(staff), details: { userId: m.user_id, email: m.email } });
  return ok(null, 'Member removed');
});

/* ---------------------------------------------------------------------------------------------- members' security */

/*
 * A member's credentials, from the project: never your own (use your profile) and never a Project Administrator's (the
 * Super Admin manages those). Two-factor authentication belongs to the person's account, so a project resets it only
 * when the account works in this project alone.
 */
async function securityTarget(db: Db, staff: StaffContext, membershipId: string) {
  const m = await membership(db, membershipId);
  if (m.id === staff.membershipId) throw AppError.conflict('This is your own account: change it on your profile page.');
  if (await withSystem((sys) => isProjectAdmin(sys, m.user_id)))
    throw AppError.forbidden("A Project Administrator's account is managed by the Super Admin.");
  return m;
}

api.post(
  '/manage/members/:id/reset-password',
  { auth: 'staff', permission: 'users.reset_password', summary: "E-mail a member a password reset link (their sessions in this project end)", params: idParams },
  async ({ db, staff, params, req }) => {
    const m = await securityTarget(db, staff, params.id);
    if (m.user_status === 'INVITED') throw AppError.conflict('This member has not accepted the invitation yet: send the invitation again instead.');
    if (m.user_status !== 'ACTIVE') throw AppError.conflict('This account is not active.');
    const token = await issueUserToken(db, m.user_id, 'RESET');
    const url = resetUrl(token);
    db.afterCommit(() => sendMail(systemMail.passwordReset(m.email, m.name, url)));
    /* As the dialog says: their open sessions end now (in this project, as the project's other security actions). */
    const sessions = await endProjectSessions(db, m.user_id, staff.project.id, SESSION_END.PASSWORD_RESET);
    await audit(db, req, { projectId: staff.project.id, action: 'member.password_reset_sent', resource: 'membership', resourceId: m.id, actor: staffActor(staff), details: { userId: m.user_id, sessions } });
    return ok({ link: !config.smtp.host ? url : null }, 'Reset link sent');
  },
);

api.post(
  '/manage/members/:id/sign-out',
  { auth: 'staff', permission: 'users.sessions', summary: "End a member's sessions in this project", params: idParams },
  async ({ db, staff, params, req }) => {
    const m = await membership(db, params.id);
    if (m.id === staff.membershipId) throw AppError.conflict('Use Sign out to end your own session.');
    if (!fullAdmin(staff) && (await isAdminMembership(db, m.id))) throw AppError.forbidden('Only a Project Administrator with full access can sign out a Project Administrator.');
    const n = await endProjectSessions(db, m.user_id, staff.project.id, SESSION_END.PROJECT_ADMIN);
    await audit(db, req, { projectId: staff.project.id, action: 'member.signed_out', resource: 'membership', resourceId: m.id, actor: staffActor(staff), details: { userId: m.user_id, sessions: n } });
    return ok({ sessions: n }, n ? `Signed out of ${n} session${n === 1 ? '' : 's'}` : 'The member had no open session in this project');
  },
);

api.post(
  '/manage/members/:id/reset-two-factor',
  {
    auth: 'staff',
    permission: 'users.two_factor',
    summary: "Reset a member's two-factor authentication (your password confirms it)",
    params: idParams,
    body: z.object({ password: enteredPassword() }).strict(),
  },
  async ({ db, staff, params, body, req }) => {
    const m = await securityTarget(db, staff, params.id);
    const mine = await one<{ password_hash: string | null }>(`SELECT password_hash FROM users WHERE id = $1`, [staff.id], db);
    if (!(await passwordMatches(body.password, mine?.password_hash))) throw AppError.validation([{ field: 'body.password', message: 'Your password is not correct' }]);
    const other = await withSystem((sys) => one(`SELECT 1 FROM project_memberships WHERE user_id = $1 AND project_id <> $2 LIMIT 1`, [m.user_id, staff.project.id], sys));
    if (other) throw AppError.conflict("This person's account is also used in other projects: ask the Super Admin to reset its two-factor authentication.");
    const u = await one<{ mfa_enabled: boolean }>(`SELECT mfa_enabled FROM users WHERE id = $1 FOR UPDATE`, [m.user_id], db);
    if (!u?.mfa_enabled) throw AppError.conflict('This member has no two-factor authentication to reset.');
    await clearMfa(db, m.user_id);
    await endProjectSessions(db, m.user_id, staff.project.id, SESSION_END.MFA_RESET);
    await audit(db, req, { projectId: staff.project.id, action: 'member.mfa_reset', resource: 'membership', resourceId: m.id, actor: staffActor(staff), details: { userId: m.user_id } });
    return ok(null, 'Two-factor authentication reset: the member sets it up again at the next sign-in, if it is required');
  },
);

/* The sessions working in this project now (a session belongs to one project at a time). */
api.get('/manage/sessions', { auth: 'staff', permission: 'users.sessions', summary: 'Open sessions in this project' }, async ({ db, staff }) => {
  const list = await rows<{ id: string; user_id: string; name: string; email: string; membership_id: string | null; created_at: Date; last_seen_at: Date; expires_at: Date; ip: string | null; user_agent: string | null; auth_method: string }>(
    `SELECT s.id, s.user_id, u.name, u.email, m.id AS membership_id, s.created_at, s.last_seen_at, s.expires_at, s.ip, s.user_agent, s.auth_method
     FROM staff_sessions s JOIN users u ON u.id = s.user_id
     LEFT JOIN project_memberships m ON m.user_id = s.user_id AND m.project_id = s.project_id
     WHERE s.project_id = $1 AND s.revoked_at IS NULL AND s.expires_at > now()
     ORDER BY s.last_seen_at DESC LIMIT 500`,
    [staff.project.id],
    db,
  );
  return ok(list.map(({ user_agent, ...x }) => ({ ...x, device: deviceOf(user_agent), current: x.id === staff.sessionId })));
});

api.post('/manage/sessions/:id/revoke', { auth: 'staff', permission: 'users.sessions', summary: 'End one session in this project', params: idParams }, async ({ db, staff, params, req }) => {
  const sess = await one<{ id: string; user_id: string; membership_id: string | null }>(
    `SELECT s.id, s.user_id, m.id AS membership_id FROM staff_sessions s
     LEFT JOIN project_memberships m ON m.user_id = s.user_id AND m.project_id = s.project_id
     WHERE s.id = $1 AND s.project_id = $2 AND s.revoked_at IS NULL AND s.expires_at > now() FOR UPDATE OF s`,
    [params.id, staff.project.id],
    db,
  );
  if (!sess) throw AppError.notFound('This session has ended already.');
  if (sess.id === staff.sessionId) throw AppError.conflict('Use Sign out to end your own session.');
  if (!fullAdmin(staff) && sess.membership_id && (await isAdminMembership(db, sess.membership_id)))
    throw AppError.forbidden('Only a Project Administrator with full access can sign out a Project Administrator.');
  await db.query(`UPDATE staff_sessions SET revoked_at = now(), revoke_reason = $2 WHERE id = $1`, [sess.id, SESSION_END.PROJECT_ADMIN]);
  await audit(db, req, { projectId: staff.project.id, action: 'member.session_ended', resource: 'session', resourceId: sess.id, actor: staffActor(staff), details: { userId: sess.user_id } });
  return ok(null, 'Session ended');
});

/* Sign-ins to this project, sign-outs and project switches, newest first (failed attempts name no project: the Super Admin sees them). */
const SIGN_IN_ACTIONS = ['staff.login', 'staff.logout', 'staff.project_selected', 'staff.project_switched'];
api.get(
  '/manage/sign-ins',
  { auth: 'staff', permission: 'audit.sign_ins', summary: 'Sign-in history of the project', query: listQuery(['created_at'] as const) },
  async ({ db, staff, query }) => {
    const params: unknown[] = [staff.project.id, SIGN_IN_ACTIONS];
    let where = `l.project_id = $1 AND l.action = ANY($2::text[])`;
    if (query.search) {
      params.push(contains(query.search));
      where += ` AND (l.actor_label ILIKE $3 OR l.ip ILIKE $3)`;
    }
    const total = (await one<{ n: number }>(`SELECT count(*)::int AS n FROM audit_logs l WHERE ${where}`, params, db))!.n;
    const list = await rows<{ id: string; action: string; actor_id: string | null; actor_label: string | null; details: Record<string, unknown> | null; ip: string | null; user_agent: string | null; created_at: Date }>(
      `SELECT l.id, l.action, l.actor_id, l.actor_label, l.details, l.ip, l.user_agent, l.created_at FROM audit_logs l
       WHERE ${where} ORDER BY l.created_at DESC, l.id DESC LIMIT ${query.limit} OFFSET ${offset(query)}`,
      params,
      db,
    );
    return ok(list.map(({ user_agent, ...x }) => ({ ...x, device: deviceOf(user_agent) })), 'Sign-ins', pageMeta(query, total));
  },
);

/* ------------------------------------------------------------------------------------------------------------ roles */

const fieldAccess = z.record(z.string().uuid(), z.record(z.string().regex(/^[a-z][a-z0-9_]{0,59}$/), z.enum(FIELD_LEVELS)));
const roleBody = z
  .object({
    name: text('Role name', 80),
    description: optionalRichText('Description', 500),
    permissions: z.array(z.string()).max(PERMISSIONS.length).refine((ps) => ps.every(isPermission), 'Unknown permission'),
    fieldAccess: fieldAccess.default({}),
    recordScope: z.enum(['ALL', 'ASSIGNED']).default('ALL'),
    /* null = every form; otherwise the role grants nothing about applications of other forms. */
    formIds: z.array(uuid('Form')).max(200).nullable().default(null),
    /* Fields this role may see but not export: { formId: [key, …] } */
    exportExclude: z.record(z.string().uuid(), z.array(z.string().regex(/^[a-z][a-z0-9_]{0,59}$/)).max(300)).default({}),
  })
  .strict();

async function assertForms(db: Db, ids: string[] | null) {
  if (!ids?.length) return;
  const found = await rows<{ id: string }>(`SELECT id FROM forms WHERE id = ANY($1::uuid[])`, [ids], db);
  if (found.length !== new Set(ids).size) throw AppError.validation([{ field: 'body.formIds', message: 'Unknown form' }]);
}

function assertGrantable(staff: StaffContext, permissions: string[]) {
  const extra = notTheirs(staff, permissions);
  if (extra.length) throw AppError.forbidden(`You cannot grant permissions you do not have: ${extra.join(', ')}`);
}

async function roleById(db: Db, id: string) {
  const r = await one<{ id: string; name: string; system_key: string | null; perms: string[] }>(
    `SELECT r.id, r.name, r.system_key, array_remove(array_agg(rp.permission_key), NULL) AS perms
     FROM roles r LEFT JOIN role_permissions rp ON rp.role_id = r.id WHERE r.id = $1 GROUP BY r.id`,
    [id],
    db,
  );
  if (!r) throw AppError.notFound('Role not found');
  return r;
}

api.get('/manage/roles', { auth: 'staff', anyPermission: ['roles.view', 'users.view'], summary: 'Roles of the project' }, async ({ db }) => {
  const list = await rows(
    `SELECT r.id, r.name, r.description, r.system_key, r.field_access, r.record_scope, r.form_ids, r.export_exclude, r.created_at, r.updated_at,
            array_remove(array_agg(DISTINCT rp.permission_key), NULL) AS permissions,
            (SELECT count(*) FROM membership_roles mr WHERE mr.role_id = r.id) AS members
     FROM roles r LEFT JOIN role_permissions rp ON rp.role_id = r.id
     GROUP BY r.id ORDER BY r.system_key IS NULL, lower(r.name)`,
    [],
    db,
  );
  return ok(list.map((r) => (r.system_key === 'project_admin' ? { ...r, permissions: PERMISSIONS.map((p) => p.key) } : r)));
});

api.post('/manage/roles', { auth: 'staff', permission: 'roles.manage', summary: 'Create a role', status: 201, body: roleBody }, async ({ db, staff, body, req }) => {
  assertGrantable(staff, body.permissions);
  await assertForms(db, body.formIds);
  const r = await one<{ id: string }>(
    `INSERT INTO roles (project_id, name, description, field_access, record_scope, form_ids, export_exclude) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [staff.project.id, body.name, body.description ?? null, JSON.stringify(body.fieldAccess), body.recordScope, body.formIds, JSON.stringify(body.exportExclude)],
    db,
  );
  for (const p of new Set(body.permissions))
    await db.query(`INSERT INTO role_permissions (project_id, role_id, permission_key) VALUES ($1, $2, $3)`, [staff.project.id, r!.id, p]);
  await audit(db, req, { projectId: staff.project.id, action: 'role.created', resource: 'role', resourceId: r!.id, actor: staffActor(staff), details: { name: body.name, permissions: body.permissions, recordScope: body.recordScope, formIds: body.formIds, exportExclude: body.exportExclude } });
  return created({ id: r!.id }, 'Role created');
});

api.put('/manage/roles/:id', { auth: 'staff', permission: 'roles.manage', summary: 'Change a role (effective at once)', params: idParams, body: roleBody }, async ({ db, staff, params, body, req }) => {
  const r = await roleById(db, params.id);
  if (r.system_key) throw AppError.conflict('The Project Administrator role cannot be changed.');
  /* Both what is added and what is taken away must be the member's own to give. */
  const changed = [...body.permissions.filter((p) => !r.perms.includes(p)), ...r.perms.filter((p) => !body.permissions.includes(p))];
  assertGrantable(staff, changed);
  assertGrantable(staff, body.permissions);
  await assertForms(db, body.formIds);
  await db.query(`UPDATE roles SET name = $2, description = $3, field_access = $4, record_scope = $5, form_ids = $6, export_exclude = $7 WHERE id = $1`, [
    r.id,
    body.name,
    body.description ?? null,
    JSON.stringify(body.fieldAccess),
    body.recordScope,
    body.formIds,
    JSON.stringify(body.exportExclude),
  ]);
  await db.query(`DELETE FROM role_permissions WHERE role_id = $1`, [r.id]);
  for (const p of new Set(body.permissions))
    await db.query(`INSERT INTO role_permissions (project_id, role_id, permission_key) VALUES ($1, $2, $3)`, [staff.project.id, r.id, p]);
  await audit(db, req, {
    projectId: staff.project.id,
    action: 'role.updated',
    resource: 'role',
    resourceId: r.id,
    actor: staffActor(staff),
    details: { name: body.name, added: body.permissions.filter((p) => !r.perms.includes(p)), removed: r.perms.filter((p) => !body.permissions.includes(p)), recordScope: body.recordScope, formIds: body.formIds, exportExclude: body.exportExclude },
  });
  return ok(null, 'Role saved');
});

api.delete('/manage/roles/:id', { auth: 'staff', permission: 'roles.manage', summary: 'Delete a role nobody has', params: idParams }, async ({ db, staff, params, req }) => {
  const r = await roleById(db, params.id);
  if (r.system_key) throw AppError.conflict('The Project Administrator role cannot be deleted.');
  await db.query(`SELECT id FROM roles WHERE id = $1 FOR UPDATE`, [r.id]);
  const n = (await one<{ n: number }>(`SELECT count(*) AS n FROM membership_roles WHERE role_id = $1`, [r.id], db))!.n;
  if (n) throw AppError.dependencies(`This role cannot be deleted because ${n} member${n === 1 ? ' has' : 's have'} it. Give them another role first.`, [{ type: 'members', count: n }]);
  await db.query(`DELETE FROM roles WHERE id = $1`, [r.id]);
  await audit(db, req, { projectId: staff.project.id, action: 'role.deleted', resource: 'role', resourceId: r.id, actor: staffActor(staff), details: { name: r.name } });
  return ok(null, 'Role deleted');
});
