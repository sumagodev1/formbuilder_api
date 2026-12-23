import { z } from 'zod';
import { config } from '../config';
import { one, rows, type Db, type TxClient } from '../db/pool';
import { Api } from '../http/api';
import { AppError, describeDependencies } from '../http/errors';
import { created, ok } from '../http/respond';
import { acceptUrl, activeAdminCount, addMember, checkUserLimit, issueUserToken, projectAdminRoleId, resetUrl } from '../identity/users';
import {
  cancelUserLinks,
  clearMfa,
  endUserSessions,
  IS_PROJECT_ADMIN,
  projectAdminSql,
  recoveryCodesLeft,
  securitySettings,
  SESSION_END,
  type SessionEnd,
} from '../identity/security';
import { contains, listQuery, offset, pageMeta } from '../lib/paging';
import { hashPassword, passwordMatches, passwordSchema } from '../lib/passwords';
import { email, enteredPassword, idParams, optionalText, personName, text, uuid } from '../lib/text';
import { MFA_TICKET_MINUTES } from '../lib/tokens';
import { deviceOf } from '../lib/user-agent';
import { isPermission, PERMISSION_GROUPS, PERMISSIONS } from '../rbac/permissions';
import { audit, platformActor } from '../services/audit';
import { sendMail, systemMail } from '../services/mailer';
import { optionalRichText } from '../lib/rich-html';

/*
 * Project Admin management (Super Admin): every Project Administrator of the platform in one place — their accounts,
 * admin roles, password and access, sessions and two-factor authentication — with a security log. A Project
 * Administrator is a staff account that holds the Project Administrator role in at least one project; the same
 * account, sessions and audit records as the workspace sign-in, never a second authentication system. Everything is
 * enforced here: the console only shows what these endpoints allow.
 */
export const adminManagementApi = new Api('Project Admin management');
const api = adminManagementApi;

const FULL_ACCESS = {
  id: null,
  name: 'Full access',
  description: 'Built in: every Project Administrator without another admin role has it. Its permissions can be changed; it cannot be renamed or deleted.',
  system: true,
};

/* The permissions a Super Admin took out of Full access (none: it is every permission). */
const fullAccessWithheld = async (db: Db): Promise<string[]> =>
  ((await one<{ withheld: string[] }>(`SELECT withheld FROM full_access_settings`, [], db))?.withheld ?? []).filter(isPermission);

/* ------------------------------------------------------------------------------------------------- administrators */

const ADMIN_COLUMNS = `u.id, u.name, u.email, u.status, u.status_reason, u.must_change_password, u.last_login_at, u.created_at, u.password_changed_at,
  (u.locked_until IS NOT NULL AND u.locked_until > now()) AS locked,
  CASE WHEN u.locked_until > now() THEN u.locked_until END AS locked_until,
  CASE WHEN u.locked_until > now() THEN u.lock_reason END AS lock_reason, u.failed_logins,
  u.mfa_enabled, u.mfa_enabled_at, u.admin_role_id, coalesce(ar.name, 'Full access') AS admin_role_name,
  (SELECT count(*)::int FROM staff_sessions s WHERE s.user_id = u.id AND s.revoked_at IS NULL AND s.expires_at > now()) AS active_sessions,
  (SELECT coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'name', p.name, 'code', p.code, 'status', m.status, 'projectStatus', p.status,
            'admin', EXISTS (SELECT 1 FROM membership_roles mr JOIN roles r ON r.id = mr.role_id WHERE mr.membership_id = m.id AND r.system_key = 'project_admin'))
          ORDER BY lower(p.name)), '[]'::jsonb)
   FROM project_memberships m JOIN projects p ON p.id = m.project_id WHERE m.user_id = u.id) AS projects`;
const ADMIN_FROM = `FROM users u LEFT JOIN admin_roles ar ON ar.id = u.admin_role_id`;

interface AdminRow {
  id: string;
  name: string;
  email: string;
  status: string;
  has_password: boolean;
  mfa_enabled: boolean;
  mfa_pending: boolean;
  admin_role_id: string | null;
  must_change_password: boolean;
}

/* A Project Administrator by id (locked for a change), or 404. */
async function adminById(db: Db, id: string, lock = false): Promise<AdminRow> {
  const u = await one<AdminRow>(
    `SELECT u.id, u.name, u.email, u.status, u.password_hash IS NOT NULL AS has_password, u.mfa_enabled, u.mfa_pending_enc IS NOT NULL AS mfa_pending,
            u.admin_role_id, u.must_change_password
     FROM users u WHERE u.id = $1 AND ${IS_PROJECT_ADMIN} ${lock ? 'FOR UPDATE OF u' : ''}`,
    [id],
    db,
  );
  if (!u) throw AppError.notFound('Project Administrator not found');
  return u;
}

const SESSION_STATUS = `CASE WHEN s.revoked_at IS NOT NULL THEN 'ENDED' WHEN s.expires_at <= now() THEN 'EXPIRED'
  WHEN s.last_seen_at < now() - interval '30 minutes' THEN 'IDLE' ELSE 'ACTIVE' END`;

const withDevice = <T extends { user_agent: string | null }>(list: T[]) => list.map(({ user_agent, ...x }) => ({ ...x, user_agent, device: deviceOf(user_agent) }));

/* Everything the administrator's page shows. */
async function adminDetail(db: Db, id: string) {
  const row = await one<Record<string, unknown>>(`SELECT ${ADMIN_COLUMNS} ${ADMIN_FROM} WHERE u.id = $1 AND ${IS_PROJECT_ADMIN}`, [id], db);
  if (!row) throw AppError.notFound('Project Administrator not found');
  const projects = await rows(
    `SELECT p.id, p.name, p.code, p.status AS project_status, m.id AS membership_id, m.status, m.created_at,
            EXISTS (SELECT 1 FROM membership_roles mr JOIN roles r ON r.id = mr.role_id WHERE mr.membership_id = m.id AND r.system_key = 'project_admin') AS admin,
            (SELECT count(DISTINCT om.id)::int FROM project_memberships om
               JOIN membership_roles omr ON omr.membership_id = om.id JOIN roles orr ON orr.id = omr.role_id AND orr.system_key = 'project_admin'
               JOIN users ou ON ou.id = om.user_id
             WHERE om.project_id = p.id AND om.status = 'ACTIVE' AND ou.status IN ('ACTIVE', 'INVITED') AND om.user_id <> $1) AS other_admins
     FROM project_memberships m JOIN projects p ON p.id = m.project_id WHERE m.user_id = $1 ORDER BY lower(p.name)`,
    [id],
    db,
  );
  const sessions = await rows<{ user_agent: string | null }>(
    `SELECT s.id, s.project_id, p.name AS project_name, s.created_at, s.last_seen_at, s.expires_at, s.revoked_at, s.revoke_reason, s.ip, s.user_agent,
            s.auth_method, ${SESSION_STATUS} AS status
     FROM staff_sessions s LEFT JOIN projects p ON p.id = s.project_id
     WHERE s.user_id = $1 ORDER BY (s.revoked_at IS NULL AND s.expires_at > now()) DESC, s.last_seen_at DESC LIMIT 20`,
    [id],
    db,
  );
  const events = await rows(
    `SELECT l.id, l.created_at, l.action, l.actor_kind, l.actor_label, l.details, l.ip, p.name AS project_name
     FROM audit_logs l LEFT JOIN projects p ON p.id = l.project_id
     WHERE (l.resource = 'user' AND l.resource_id = $1::text)
        OR (l.resource = 'membership' AND l.resource_id IN (SELECT id::text FROM project_memberships WHERE user_id = $1::uuid))
     ORDER BY l.created_at DESC, l.id DESC LIMIT 15`,
    [id],
    db,
  );
  return { ...row, projects, sessions: withDevice(sessions), events, recovery_codes_left: row.mfa_enabled ? await recoveryCodesLeft(db, id) : 0 };
}

const ADMIN_STATUSES = ['ACTIVE', 'INVITED', 'INACTIVE', 'SUSPENDED', 'LOCKED'] as const;
const SORTS = { name: 'lower(u.name)', email: 'u.email', last_login_at: 'u.last_login_at', created_at: 'u.created_at' } as const;

api.get(
  '/platform/project-admins',
  {
    auth: 'platform',
    summary: 'Project Administrators of the platform: search, filter by status, admin role, project and two-factor, sort and page',
    query: listQuery(['name', 'email', 'last_login_at', 'created_at'] as const, 'ASC').extend({
      status: z.enum(ADMIN_STATUSES).optional(),
      /* An admin role's id, or "full" for Full access. */
      roleId: z.union([uuid('Admin role'), z.literal('full')]).optional(),
      projectId: uuid('Project').optional(),
      mfa: z.enum(['on', 'off']).optional(),
      /* required: accounts that must choose a new password at the next sign-in. */
      passwordChange: z.enum(['required']).optional(),
    }),
  },
  async ({ db, query }) => {
    const where = [IS_PROJECT_ADMIN];
    const params: unknown[] = [];
    const add = (sql: (n: string) => string, value: unknown) => {
      params.push(value);
      where.push(sql(`$${params.length}`));
    };
    if (query.status === 'LOCKED') where.push(`u.locked_until > now()`);
    else if (query.status) add((n) => `u.status = ${n}`, query.status);
    if (query.roleId === 'full') where.push(`u.admin_role_id IS NULL`);
    else if (query.roleId) add((n) => `u.admin_role_id = ${n}`, query.roleId);
    if (query.projectId)
      add(
        (n) => `EXISTS (SELECT 1 FROM project_memberships pm JOIN membership_roles pmr ON pmr.membership_id = pm.id
                 JOIN roles pr ON pr.id = pmr.role_id AND pr.system_key = 'project_admin' WHERE pm.user_id = u.id AND pm.project_id = ${n})`,
        query.projectId,
      );
    if (query.mfa) where.push(query.mfa === 'on' ? 'u.mfa_enabled' : 'NOT u.mfa_enabled');
    if (query.passwordChange) where.push('u.must_change_password');
    if (query.search)
      add(
        (n) => `(u.name ILIKE ${n} OR u.email ILIKE ${n} OR EXISTS (SELECT 1 FROM project_memberships sm JOIN projects sp ON sp.id = sm.project_id
                 WHERE sm.user_id = u.id AND (sp.name ILIKE ${n} OR sp.code ILIKE ${n})))`,
        contains(query.search),
      );
    const w = where.join(' AND ');
    const total = (await one<{ n: number }>(`SELECT count(*)::int AS n FROM users u WHERE ${w}`, params, db))!.n;
    const order = `${SORTS[query.sortBy]} ${query.sortOrder}${query.sortBy === 'last_login_at' ? ' NULLS LAST' : ''}, u.id`;
    const list = await rows(`SELECT ${ADMIN_COLUMNS} ${ADMIN_FROM} WHERE ${w} ORDER BY ${order} LIMIT ${query.limit} OFFSET ${offset(query)}`, params, db);
    return ok(list, 'Project Administrators', pageMeta(query, total));
  },
);

api.get('/platform/project-admins/:id', { auth: 'platform', summary: 'A Project Administrator: account, projects, sessions and recent security events', params: idParams }, async ({ db, params }) =>
  ok(await adminDetail(db, params.id)),
);

async function adminRoleById(db: Db, id: string) {
  const r = await one<{ id: string; name: string }>(`SELECT id, name FROM admin_roles WHERE id = $1`, [id], db);
  if (!r) throw AppError.validation([{ field: 'body.roleId', message: 'This admin role does not exist' }]);
  return r;
}

/*
 * Makes an existing account a Project Administrator of one more project: a new membership, or the role added to a
 * membership the account has there. Counts against the project's user limit when it takes an active place.
 */
async function addAdminMembership(db: TxClient, user: { id: string; name: string; email: string; status: string }, p: { id: string; name: string }) {
  const roleId = await projectAdminRoleId(db, p.id);
  const existing = await one<{ id: string; status: string }>(`SELECT id, status FROM project_memberships WHERE project_id = $1 AND user_id = $2 FOR UPDATE`, [p.id, user.id], db);
  if (existing) {
    if (await one(`SELECT 1 FROM membership_roles WHERE membership_id = $1 AND role_id = $2`, [existing.id, roleId], db))
      throw AppError.conflict(`${user.name} is already a Project Administrator of ${p.name}.`);
    await db.query(`INSERT INTO membership_roles (project_id, membership_id, role_id) VALUES ($1, $2, $3)`, [p.id, existing.id, roleId]);
    if (existing.status !== 'ACTIVE') {
      await checkUserLimit(db, p.id);
      await db.query(`UPDATE project_memberships SET status = 'ACTIVE' WHERE id = $1`, [existing.id]);
    }
  } else {
    await checkUserLimit(db, p.id);
    const m = await one<{ id: string }>(`INSERT INTO project_memberships (project_id, user_id, status) VALUES ($1, $2, 'ACTIVE') RETURNING id`, [p.id, user.id], db);
    await db.query(`INSERT INTO membership_roles (project_id, membership_id, role_id) VALUES ($1, $2, $3)`, [p.id, m!.id, roleId]);
  }
  if (user.status === 'ACTIVE') db.afterCommit(() => sendMail(systemMail.addedToProject(user.email, user.name, p.name, `${config.appUrl}/manage/login`)));
}

api.post(
  '/platform/project-admins',
  {
    auth: 'platform',
    summary: 'Create a Project Administrator of one or more projects (an existing account with this e-mail is linked, never duplicated)',
    status: 201,
    body: z
      .object({
        name: personName('Name', 150),
        email,
        mode: z.enum(['invite', 'password']).default('invite'),
        password: passwordSchema.optional(),
        projectIds: z.array(uuid('Project')).min(1, 'Choose at least one project').max(50),
        /* null = Full access; not given = unchanged for an existing account (Full access for a new one). */
        roleId: uuid('Admin role').nullable().optional(),
      })
      .strict()
      .refine((a) => a.mode === 'invite' || !!a.password, { message: 'Temporary password is required', path: ['password'] }),
  },
  async ({ db, admin, body, req }) => {
    const ids = [...new Set(body.projectIds)];
    const found = await rows<{ id: string; name: string }>(`SELECT id, name FROM projects WHERE id = ANY($1::uuid[])`, [ids], db);
    if (found.length !== ids.length) throw AppError.validation([{ field: 'body.projectIds', message: 'Unknown project' }]);
    const projects = ids.map((id) => found.find((p) => p.id === id)!);
    const role = body.roleId ? await adminRoleById(db, body.roleId) : null;
    const first = await addMember(db, projects[0]!.id, projects[0]!.name, body, [await projectAdminRoleId(db, projects[0]!.id)], null);
    const user = (await one<{ id: string; name: string; email: string; status: string }>(`SELECT id, name, email, status FROM users WHERE id = $1`, [first.userId], db))!;
    for (const p of projects.slice(1)) await addAdminMembership(db, user, p);
    if (body.roleId !== undefined) await db.query(`UPDATE users SET admin_role_id = $2 WHERE id = $1`, [user.id, body.roleId]);
    for (const p of projects)
      await audit(db, req, { projectId: p.id, action: 'project.admin_added', resource: 'user', resourceId: user.id, actor: platformActor(admin), details: { mode: body.mode, existingUser: !first.created } });
    if (first.created)
      await audit(db, req, {
        projectId: null,
        action: 'project.admin_account_created',
        resource: 'user',
        resourceId: user.id,
        actor: platformActor(admin),
        details: { name: user.name, email: user.email, mode: body.mode, projects: projects.map((p) => p.name), role: role?.name ?? FULL_ACCESS.name },
      });
    return created({ userId: user.id, existingUser: !first.created, inviteUrl: first.inviteUrl }, first.created ? 'Project Administrator created' : 'Existing account added as Project Administrator');
  },
);

api.patch(
  '/platform/project-admins/:id',
  {
    auth: 'platform',
    summary: "Change a Project Administrator's name, e-mail or admin role (effective at once)",
    params: idParams,
    body: z
      .object({ name: personName('Name', 150).optional(), email: email.optional(), roleId: uuid('Admin role').nullable().optional() })
      .strict(),
  },
  async ({ db, admin, params, body, req }) => {
    const u = await adminById(db, params.id, true);
    const fields: string[] = [];
    if (body.name !== undefined && body.name !== u.name) fields.push('name');
    if (body.email !== undefined && body.email !== u.email) {
      if (await one(`SELECT 1 FROM users WHERE email = $1 AND id <> $2`, [body.email, u.id], db)) throw AppError.conflict('Another account uses this e-mail address.');
      fields.push('email');
    }
    if (fields.length) {
      await db.query(`UPDATE users SET name = coalesce($2, name), email = coalesce($3, email) WHERE id = $1`, [u.id, body.name ?? null, body.email ?? null]);
      /* Links sent to the old address stop working. */
      if (fields.includes('email')) await cancelUserLinks(db, u.id);
      await audit(db, req, { projectId: null, action: 'project.admin_updated', resource: 'user', resourceId: u.id, actor: platformActor(admin), details: { fields, ...(fields.includes('email') ? { previousEmail: u.email } : {}) } });
    }
    if (body.roleId !== undefined && body.roleId !== u.admin_role_id) {
      const to = body.roleId ? await adminRoleById(db, body.roleId) : null;
      const from = u.admin_role_id ? await one<{ name: string }>(`SELECT name FROM admin_roles WHERE id = $1`, [u.admin_role_id], db) : null;
      await db.query(`UPDATE users SET admin_role_id = $2 WHERE id = $1`, [u.id, body.roleId]);
      await audit(db, req, { projectId: null, action: 'project.admin_role_changed', resource: 'user', resourceId: u.id, actor: platformActor(admin), details: { from: from?.name ?? FULL_ACCESS.name, to: to?.name ?? FULL_ACCESS.name } });
    }
    return ok(await adminDetail(db, u.id), 'Saved');
  },
);

/* The projects an administrator leaves without an active Project Administrator (when deactivated, suspended or deleted). */
async function projectsLeftWithoutAdmin(db: Db, userId: string): Promise<string[]> {
  const mine = await rows<{ id: string; name: string; membership_id: string }>(
    `SELECT p.id, p.name, m.id AS membership_id FROM project_memberships m JOIN projects p ON p.id = m.project_id
     JOIN membership_roles mr ON mr.membership_id = m.id JOIN roles r ON r.id = mr.role_id AND r.system_key = 'project_admin'
     WHERE m.user_id = $1 AND m.status = 'ACTIVE' ORDER BY lower(p.name)`,
    [userId],
    db,
  );
  const out: string[] = [];
  for (const p of mine) if ((await activeAdminCount(db, p.id, p.membership_id)) === 0) out.push(p.name);
  return out;
}

const STATUS_END: Record<'INACTIVE' | 'SUSPENDED', SessionEnd> = { INACTIVE: SESSION_END.ACCOUNT_DEACTIVATED, SUSPENDED: SESSION_END.ACCOUNT_SUSPENDED };

api.post(
  '/platform/project-admins/:id/status',
  {
    auth: 'platform',
    summary: 'Activate, deactivate or suspend a Project Administrator account (deactivated and suspended accounts are signed out everywhere)',
    params: idParams,
    body: z.object({ status: z.enum(['ACTIVE', 'INACTIVE', 'SUSPENDED']), reason: optionalText('Reason', 300) }).strict(),
  },
  async ({ db, admin, params, body, req }) => {
    const u = await adminById(db, params.id, true);
    const current = u.status === 'INVITED' ? 'ACTIVE' : u.status;
    if (current === body.status) return ok({ ...(await adminDetail(db, u.id)), withoutAdmin: [] }, 'Nothing changed');
    /* Before the change: projects whose only active administrator this account is. */
    const withoutAdmin = body.status === 'ACTIVE' ? [] : await projectsLeftWithoutAdmin(db, u.id);
    if (body.status === 'ACTIVE') {
      /* An invitation that was never accepted is an invitation again. */
      await db.query(`UPDATE users SET status = CASE WHEN password_hash IS NULL THEN 'INVITED' ELSE 'ACTIVE' END, status_reason = NULL WHERE id = $1`, [u.id]);
    } else {
      await db.query(`UPDATE users SET status = $2, status_reason = $3 WHERE id = $1`, [u.id, body.status, body.reason ?? null]);
      await endUserSessions(db, u.id, STATUS_END[body.status]);
      await cancelUserLinks(db, u.id);
    }
    const action = { ACTIVE: 'project.admin_account_activated', INACTIVE: 'project.admin_account_deactivated', SUSPENDED: 'project.admin_account_suspended' }[body.status];
    await audit(db, req, { projectId: null, action, resource: 'user', resourceId: u.id, actor: platformActor(admin), details: { from: u.status, reason: body.reason ?? null, withoutAdmin } });
    const done = { ACTIVE: 'Account activated', INACTIVE: 'Account deactivated', SUSPENDED: 'Account suspended' }[body.status];
    return ok({ ...(await adminDetail(db, u.id)), withoutAdmin }, done);
  },
);

api.post(
  '/platform/project-admins/:id/lock',
  {
    auth: 'platform',
    summary: 'Lock a Project Administrator account for a while (signed out everywhere; no sign-in until it ends or is unlocked)',
    params: idParams,
    body: z.object({ hours: z.number().int().min(1).max(24 * 90), reason: optionalText('Reason', 300) }).strict(),
  },
  async ({ db, admin, params, body, req }) => {
    const u = await adminById(db, params.id, true);
    const reason = body.reason ?? 'Locked by a Super Admin';
    await db.query(`UPDATE users SET locked_until = now() + make_interval(hours => $2), lock_reason = $3 WHERE id = $1`, [u.id, body.hours, reason]);
    const sessions = await endUserSessions(db, u.id, SESSION_END.ACCOUNT_LOCKED);
    await audit(db, req, { projectId: null, action: 'project.admin_locked', resource: 'user', resourceId: u.id, actor: platformActor(admin), details: { hours: body.hours, reason, sessions } });
    return ok(await adminDetail(db, u.id), `Account locked for ${body.hours} hour${body.hours === 1 ? '' : 's'}`);
  },
);

api.post('/platform/project-admins/:id/unlock', { auth: 'platform', summary: 'Unlock a Project Administrator account (also a lock of failed sign-ins)', params: idParams }, async ({ db, admin, params, req }) => {
  const u = await adminById(db, params.id, true);
  await db.query(`UPDATE users SET locked_until = NULL, lock_reason = NULL, failed_logins = 0 WHERE id = $1`, [u.id]);
  await audit(db, req, { projectId: null, action: 'project.admin_unlocked', resource: 'user', resourceId: u.id, actor: platformActor(admin) });
  return ok(await adminDetail(db, u.id), 'Account unlocked');
});

/* The name of a project an invitation can name (the account's first project as administrator). */
async function firstProjectName(db: Db, userId: string): Promise<string> {
  const p = await one<{ name: string }>(
    `SELECT p.name FROM project_memberships m JOIN projects p ON p.id = m.project_id WHERE m.user_id = $1 ORDER BY m.created_at LIMIT 1`,
    [userId],
    db,
  );
  return p?.name ?? 'your project';
}

api.post(
  '/platform/project-admins/:id/password',
  {
    auth: 'platform',
    summary: 'Reset a Project Administrator password: e-mail a one-time link, or set a temporary password to be changed at the next sign-in',
    params: idParams,
    body: z
      .object({ mode: z.enum(['link', 'temporary']), password: passwordSchema.optional() })
      .strict()
      .refine((b) => b.mode === 'link' || !!b.password, { message: 'Temporary password is required', path: ['password'] }),
  },
  async ({ db, admin, params, body, req }) => {
    const u = await adminById(db, params.id, true);
    if (!['ACTIVE', 'INVITED'].includes(u.status)) throw AppError.conflict('Activate the account first.');
    if (body.mode === 'link') {
      const kind = u.status === 'INVITED' ? 'INVITE' : 'RESET';
      const token = await issueUserToken(db, u.id, kind);
      const url = kind === 'INVITE' ? acceptUrl(token) : resetUrl(token);
      const mail = kind === 'INVITE' ? systemMail.invitation(u.email, u.name, await firstProjectName(db, u.id), url) : systemMail.passwordReset(u.email, u.name, url);
      if (kind === 'RESET') await endUserSessions(db, u.id, SESSION_END.PASSWORD_RESET);
      db.afterCommit(() => sendMail(mail));
      await audit(db, req, { projectId: null, action: 'project.admin_credentials_reset', resource: 'user', resourceId: u.id, actor: platformActor(admin), details: { kind } });
      return ok({ link: !config.smtp.host ? url : null }, kind === 'INVITE' ? 'Invitation sent again' : 'Reset link sent');
    }
    await db.query(
      `UPDATE users SET password_hash = $2, must_change_password = true, password_changed_at = now(), failed_logins = 0,
         status = CASE WHEN status = 'INVITED' THEN 'ACTIVE' ELSE status END WHERE id = $1`,
      [u.id, await hashPassword(body.password!)],
    );
    await cancelUserLinks(db, u.id);
    await endUserSessions(db, u.id, SESSION_END.PASSWORD_RESET);
    await audit(db, req, { projectId: null, action: 'project.admin_password_set', resource: 'user', resourceId: u.id, actor: platformActor(admin) });
    return ok({ link: null }, 'Temporary password set: it must be changed at the next sign-in');
  },
);

api.post(
  '/platform/project-admins/:id/force-password-change',
  {
    auth: 'platform',
    summary: 'Require (or stop requiring) a new password at the next sign-in; open sessions can only change the password meanwhile',
    params: idParams,
    body: z.object({ required: z.boolean() }).strict(),
  },
  async ({ db, admin, params, body, req }) => {
    const u = await adminById(db, params.id, true);
    if (!u.has_password) throw AppError.conflict('This account has no password yet: the invitation sets one.');
    await db.query(`UPDATE users SET must_change_password = $2 WHERE id = $1`, [u.id, body.required]);
    await audit(db, req, { projectId: null, action: 'project.admin_password_change_forced', resource: 'user', resourceId: u.id, actor: platformActor(admin), details: { required: body.required } });
    return ok(await adminDetail(db, u.id), body.required ? 'A new password is required at the next sign-in' : 'No new password required');
  },
);

api.post('/platform/project-admins/:id/sign-out', { auth: 'platform', summary: 'Sign a Project Administrator out of every device', params: idParams }, async ({ db, admin, params, req }) => {
  const u = await adminById(db, params.id, true);
  const sessions = await endUserSessions(db, u.id, SESSION_END.SUPER_ADMIN);
  await audit(db, req, { projectId: null, action: 'project.admin_signed_out', resource: 'user', resourceId: u.id, actor: platformActor(admin), details: { sessions } });
  return ok({ sessions }, sessions ? `Signed out of ${sessions} session${sessions === 1 ? '' : 's'}` : 'No open session');
});

api.post(
  '/platform/project-admins/:id/revoke-credentials',
  { auth: 'platform', summary: 'Revoke every credential in use: sessions, unused invitation and reset links, a two-factor setup in progress', params: idParams },
  async ({ db, admin, params, req }) => {
    const u = await adminById(db, params.id, true);
    const sessions = await endUserSessions(db, u.id, SESSION_END.CREDENTIALS_REVOKED);
    await cancelUserLinks(db, u.id);
    await db.query(`UPDATE users SET mfa_pending_enc = NULL WHERE id = $1`, [u.id]);
    await audit(db, req, { projectId: null, action: 'project.admin_credentials_revoked', resource: 'user', resourceId: u.id, actor: platformActor(admin), details: { sessions } });
    return ok({ sessions }, 'Credentials revoked');
  },
);

api.post(
  '/platform/project-admins/:id/mfa/reset',
  {
    auth: 'platform',
    summary: "Reset a Project Administrator's two-factor authentication (confirmed with your own password)",
    params: idParams,
    body: z.object({ password: enteredPassword() }).strict(),
  },
  async ({ db, admin, params, body, req }) => {
    const mine = await one<{ password_hash: string }>(`SELECT password_hash FROM platform_admins WHERE id = $1`, [admin.id], db);
    if (!(await passwordMatches(body.password, mine?.password_hash))) throw AppError.validation([{ field: 'body.password', message: 'Your password is not correct' }]);
    const u = await adminById(db, params.id, true);
    if (!u.mfa_enabled && !u.mfa_pending) throw AppError.conflict('This account has no two-factor authentication to reset.');
    await clearMfa(db, u.id);
    const sessions = await endUserSessions(db, u.id, SESSION_END.MFA_RESET);
    await audit(db, req, { projectId: null, action: 'project.admin_mfa_reset', resource: 'user', resourceId: u.id, actor: platformActor(admin), details: { sessions } });
    return ok(await adminDetail(db, u.id), 'Two-factor authentication reset');
  },
);

api.post(
  '/platform/project-admins/:id/projects',
  { auth: 'platform', summary: 'Make the account Project Administrator of one more project', params: idParams, body: z.object({ projectId: uuid('Project') }).strict() },
  async ({ db, admin, params, body, req }) => {
    const u = await adminById(db, params.id, true);
    const p = await one<{ id: string; name: string }>(`SELECT id, name FROM projects WHERE id = $1`, [body.projectId], db);
    if (!p) throw AppError.validation([{ field: 'body.projectId', message: 'Unknown project' }]);
    await addAdminMembership(db, u, p);
    await audit(db, req, { projectId: p.id, action: 'project.admin_added', resource: 'user', resourceId: u.id, actor: platformActor(admin), details: { existingUser: true } });
    return ok(await adminDetail(db, u.id), `Added to ${p.name}`);
  },
);

/* The account and its memberships go; what it did stays in the activity records (by name and e-mail). */
api.delete('/platform/project-admins/:id', { auth: 'platform', summary: 'Delete a Project Administrator account permanently', params: idParams }, async ({ db, admin, params, req }) => {
  const u = await adminById(db, params.id, true);
  const alone = await projectsLeftWithoutAdmin(db, u.id);
  if (alone.length)
    throw AppError.conflict(`${u.name} is the only active Project Administrator of ${alone.join(', ')}. Add another administrator there first, or suspend the account instead.`);
  const assigned = (await one<{ n: number }>(
    `SELECT count(*)::int AS n FROM application_assignments a JOIN project_memberships m ON m.id = a.membership_id WHERE m.user_id = $1`,
    [u.id],
    db,
  ))!.n;
  if (assigned) {
    const deps = [{ type: 'assigned applications', count: assigned }];
    throw AppError.dependencies(`This account cannot be deleted because it has ${describeDependencies(deps)}. Reassign them, or suspend the account instead.`, deps);
  }
  const projects = (await rows<{ name: string }>(`SELECT p.name FROM project_memberships m JOIN projects p ON p.id = m.project_id WHERE m.user_id = $1 ORDER BY p.name`, [u.id], db)).map((p) => p.name);
  await db.query(`DELETE FROM project_memberships WHERE user_id = $1`, [u.id]);
  await db.query(`DELETE FROM users WHERE id = $1`, [u.id]);
  await audit(db, req, { projectId: null, action: 'project.admin_deleted', resource: 'user', resourceId: u.id, actor: platformActor(admin), details: { name: u.name, email: u.email, projects } });
  return ok(null, 'Account deleted');
});

/* ---------------------------------------------------------------------------------------------------- admin roles */

api.get('/platform/admin-permissions', { auth: 'platform', summary: 'The permissions an admin role is made of, by group' }, async () =>
  ok({ groups: PERMISSION_GROUPS, permissions: PERMISSIONS }),
);

const rolePermissions = z
  .array(z.string())
  .min(1, 'Choose at least one permission')
  .max(PERMISSIONS.length)
  .refine((ps) => ps.every(isPermission), 'Unknown permission');
const roleBody = z
  .object({
    name: text('Role name', 80),
    description: optionalRichText('Description', 500),
    permissions: rolePermissions,
  })
  .strict();

async function assertRoleName(db: Db, name: string, id: string | null) {
  if (name.trim().toLowerCase() === FULL_ACCESS.name.toLowerCase()) throw AppError.conflict(`"${FULL_ACCESS.name}" is the built-in role: choose another name.`);
  if (await one(`SELECT 1 FROM admin_roles WHERE lower(name) = lower($1) AND id IS DISTINCT FROM $2`, [name.trim(), id], db))
    throw AppError.conflict('An admin role with this name exists.');
}

async function roleRow(db: Db, id: string) {
  const r = await one<{ id: string; name: string; permissions: string[] }>(
    `SELECT r.id, r.name, array_remove(array_agg(ap.permission_key), NULL) AS permissions
     FROM admin_roles r LEFT JOIN admin_role_permissions ap ON ap.role_id = r.id WHERE r.id = $1 GROUP BY r.id`,
    [id],
    db,
  );
  if (!r) throw AppError.notFound('Admin role not found');
  return r;
}

api.get('/platform/admin-roles', { auth: 'platform', summary: 'Admin roles: the built-in Full access first, then the custom ones, with how many administrators have each' }, async ({ db }) => {
  const list = await rows(
    `SELECT r.id, r.name, r.description, r.created_at, r.updated_at,
            array_remove(array_agg(ap.permission_key ORDER BY ap.permission_key), NULL) AS permissions,
            (SELECT count(*)::int FROM users u WHERE u.admin_role_id = r.id AND ${IS_PROJECT_ADMIN}) AS admins
     FROM admin_roles r LEFT JOIN admin_role_permissions ap ON ap.role_id = r.id GROUP BY r.id ORDER BY lower(r.name)`,
    [],
    db,
  );
  const full = (await one<{ n: number }>(`SELECT count(*)::int AS n FROM users u WHERE u.admin_role_id IS NULL AND ${IS_PROJECT_ADMIN}`, [], db))!.n;
  const withheld = await fullAccessWithheld(db);
  const allowed = PERMISSIONS.map((p) => p.key).filter((k) => !withheld.includes(k));
  return ok([{ ...FULL_ACCESS, permissions: allowed, withheld, admins: full }, ...list.map((r) => ({ ...r, system: false }))]);
});

api.post('/platform/admin-roles', { auth: 'platform', summary: 'Create an admin role', status: 201, body: roleBody }, async ({ db, admin, body, req }) => {
  await assertRoleName(db, body.name, null);
  const r = await one<{ id: string }>(`INSERT INTO admin_roles (name, description, created_by, updated_by) VALUES ($1, $2, $3, $3) RETURNING id`, [body.name.trim(), body.description ?? null, admin.id], db);
  for (const p of new Set(body.permissions)) await db.query(`INSERT INTO admin_role_permissions (role_id, permission_key) VALUES ($1, $2)`, [r!.id, p]);
  await audit(db, req, { projectId: null, action: 'admin_role.created', resource: 'admin_role', resourceId: r!.id, actor: platformActor(admin), details: { name: body.name, permissions: [...new Set(body.permissions)] } });
  return created({ id: r!.id }, 'Admin role created');
});

/* Before /:id, which would take "full" for a malformed id. */
api.put(
  '/platform/admin-roles/full',
  {
    auth: 'platform',
    summary: 'Change what the built-in Full access allows (effective at once for every administrator without another admin role)',
    body: z.object({ permissions: rolePermissions }).strict(),
  },
  async ({ db, admin, body, req }) => {
    /* One change at a time, so that the record says what this one added and removed. */
    await db.query(`INSERT INTO full_access_settings (id) VALUES (true) ON CONFLICT (id) DO NOTHING`);
    await db.query(`SELECT id FROM full_access_settings FOR UPDATE`);
    const before = await fullAccessWithheld(db);
    const withheld = PERMISSIONS.map((p) => p.key).filter((k) => !body.permissions.includes(k));
    const added = before.filter((k) => !withheld.includes(k));
    const removed = withheld.filter((k) => !before.includes(k));
    if (!added.length && !removed.length) return ok(null, 'Nothing changed');
    await db.query(`UPDATE full_access_settings SET withheld = $1, updated_by = $2, updated_at = now()`, [withheld, admin.id]);
    await audit(db, req, { projectId: null, action: 'admin_role.updated', resource: 'admin_role', resourceId: null, actor: platformActor(admin), details: { name: FULL_ACCESS.name, added, removed } });
    return ok(null, 'Full access saved');
  },
);

api.put('/platform/admin-roles/:id', { auth: 'platform', summary: 'Change an admin role (effective at once for every administrator who has it)', params: idParams, body: roleBody }, async ({ db, admin, params, body, req }) => {
  const r = await roleRow(db, params.id);
  await db.query(`SELECT id FROM admin_roles WHERE id = $1 FOR UPDATE`, [r.id]);
  await assertRoleName(db, body.name, r.id);
  const next = [...new Set(body.permissions)];
  await db.query(`UPDATE admin_roles SET name = $2, description = $3, updated_by = $4 WHERE id = $1`, [r.id, body.name.trim(), body.description ?? null, admin.id]);
  await db.query(`DELETE FROM admin_role_permissions WHERE role_id = $1`, [r.id]);
  for (const p of next) await db.query(`INSERT INTO admin_role_permissions (role_id, permission_key) VALUES ($1, $2)`, [r.id, p]);
  await audit(db, req, {
    projectId: null,
    action: 'admin_role.updated',
    resource: 'admin_role',
    resourceId: r.id,
    actor: platformActor(admin),
    details: { name: body.name, ...(r.name !== body.name.trim() ? { previousName: r.name } : {}), added: next.filter((p) => !r.permissions.includes(p)), removed: r.permissions.filter((p) => !next.includes(p)) },
  });
  return ok(null, 'Admin role saved');
});

api.delete('/platform/admin-roles/:id', { auth: 'platform', summary: 'Delete an admin role no administrator has', params: idParams }, async ({ db, admin, params, req }) => {
  const r = await roleRow(db, params.id);
  await db.query(`SELECT id FROM admin_roles WHERE id = $1 FOR UPDATE`, [r.id]);
  const n = (await one<{ n: number }>(`SELECT count(*)::int AS n FROM users WHERE admin_role_id = $1`, [r.id], db))!.n;
  if (n) throw AppError.dependencies(`This role cannot be deleted because ${n} administrator${n === 1 ? ' has' : 's have'} it. Give them another role first.`, [{ type: 'administrators', count: n }]);
  await db.query(`DELETE FROM admin_roles WHERE id = $1`, [r.id]);
  await audit(db, req, { projectId: null, action: 'admin_role.deleted', resource: 'admin_role', resourceId: r.id, actor: platformActor(admin), details: { name: r.name } });
  return ok(null, 'Admin role deleted');
});

/* ------------------------------------------------------------------------------------------------------- sessions */

const LIVE = `s.revoked_at IS NULL AND s.expires_at > now()`;

api.get(
  '/platform/sessions',
  {
    auth: 'platform',
    summary: 'Sessions of Project Administrators: open ones, or those of the last 30 days that ended; with device, IP and activity',
    query: listQuery(['last_seen_at', 'created_at'] as const).extend({
      status: z.enum(['active', 'ended', 'all']).default('active'),
      userId: uuid('Administrator').optional(),
    }),
  },
  async ({ db, query }) => {
    const where = [IS_PROJECT_ADMIN];
    const params: unknown[] = [];
    if (query.status === 'active') where.push(LIVE);
    else if (query.status === 'ended') where.push(`NOT (${LIVE}) AND s.created_at > now() - interval '30 days'`);
    else where.push(`(${LIVE} OR s.created_at > now() - interval '30 days')`);
    if (query.userId) {
      params.push(query.userId);
      where.push(`s.user_id = $${params.length}`);
    }
    if (query.search) {
      params.push(contains(query.search));
      const n = `$${params.length}`;
      where.push(`(u.name ILIKE ${n} OR u.email ILIKE ${n} OR s.ip ILIKE ${n} OR p.name ILIKE ${n})`);
    }
    const from = `FROM staff_sessions s JOIN users u ON u.id = s.user_id LEFT JOIN projects p ON p.id = s.project_id`;
    const w = where.join(' AND ');
    const total = (await one<{ n: number }>(`SELECT count(*)::int AS n ${from} WHERE ${w}`, params, db))!.n;
    const list = await rows<{ user_agent: string | null }>(
      `SELECT s.id, s.user_id, u.name, u.email, s.project_id, p.name AS project_name, s.created_at, s.last_seen_at, s.expires_at, s.revoked_at,
              s.revoke_reason, s.ip, s.user_agent, s.auth_method, ${SESSION_STATUS} AS status
       ${from} WHERE ${w} ORDER BY s.${query.sortBy} ${query.sortOrder}, s.id LIMIT ${query.limit} OFFSET ${offset(query)}`,
      params,
      db,
    );
    const summary = await one<{ sessions: number; admins: number }>(
      `SELECT count(*)::int AS sessions, count(DISTINCT s.user_id)::int AS admins FROM staff_sessions s JOIN users u ON u.id = s.user_id WHERE ${LIVE} AND ${IS_PROJECT_ADMIN}`,
      [],
      db,
    );
    return ok({ sessions: withDevice(list), summary }, 'Sessions', pageMeta(query, total));
  },
);

api.post('/platform/sessions/:id/revoke', { auth: 'platform', summary: "End one open session of a Project Administrator", params: idParams }, async ({ db, admin, params, req }) => {
  const s = await one<{ id: string; user_id: string }>(
    `SELECT s.id, s.user_id FROM staff_sessions s JOIN users u ON u.id = s.user_id WHERE s.id = $1 AND ${LIVE} AND ${IS_PROJECT_ADMIN} FOR UPDATE OF s`,
    [params.id],
    db,
  );
  if (!s) throw AppError.notFound('This session has ended already.');
  await db.query(`UPDATE staff_sessions SET revoked_at = now(), revoke_reason = $2 WHERE id = $1`, [s.id, SESSION_END.SUPER_ADMIN]);
  await audit(db, req, { projectId: null, action: 'project.admin_session_revoked', resource: 'user', resourceId: s.user_id, actor: platformActor(admin), details: { sessionId: s.id } });
  return ok(null, 'Session ended');
});

/* Logout All: every open session of every Project Administrator ends now (each request checks its session). */
api.post(
  '/platform/sessions/revoke-all',
  { auth: 'platform', summary: 'Sign every Project Administrator out of every device', body: z.object({ confirm: z.literal(true) }).strict() },
  async ({ db, admin, req }) => {
    const ended = await rows<{ user_id: string }>(
      `UPDATE staff_sessions s SET revoked_at = now(), revoke_reason = $1 FROM users u
       WHERE u.id = s.user_id AND ${LIVE} AND ${IS_PROJECT_ADMIN} RETURNING s.user_id`,
      [SESSION_END.LOGOUT_ALL],
      db,
    );
    const admins = new Set(ended.map((e) => e.user_id)).size;
    await audit(db, req, { projectId: null, action: 'project.admins_signed_out_all', resource: 'platform', resourceId: null, actor: platformActor(admin), details: { sessions: ended.length, admins } });
    return ok({ sessions: ended.length, admins }, `${admins} administrator${admins === 1 ? '' : 's'} signed out of ${ended.length} session${ended.length === 1 ? '' : 's'}`);
  },
);

/* ------------------------------------------------------------------------------------------- security settings */

async function securityOverview(db: Db) {
  const settings = await securitySettings(db);
  const accounts = await one(
    `SELECT count(*)::int AS admins, count(*) FILTER (WHERE u.mfa_enabled)::int AS mfa_enabled,
            count(*) FILTER (WHERE u.status = 'ACTIVE')::int AS active, count(*) FILTER (WHERE u.status = 'INVITED')::int AS invited,
            count(*) FILTER (WHERE u.status = 'INACTIVE')::int AS inactive, count(*) FILTER (WHERE u.status = 'SUSPENDED')::int AS suspended,
            count(*) FILTER (WHERE u.locked_until > now())::int AS locked, count(*) FILTER (WHERE u.must_change_password)::int AS must_change_password
     FROM users u WHERE ${IS_PROJECT_ADMIN}`,
    [],
    db,
  );
  const sessions = await one(
    `SELECT count(*)::int AS sessions, count(DISTINCT s.user_id)::int AS admins FROM staff_sessions s JOIN users u ON u.id = s.user_id WHERE ${LIVE} AND ${IS_PROJECT_ADMIN}`,
    [],
    db,
  );
  const failed = await one<{ n: number }>(`SELECT count(*)::int AS n FROM audit_logs WHERE action IN ('staff.login_failed', 'staff.mfa_failed') AND created_at > now() - interval '24 hours'`, [], db);
  return {
    ...settings,
    accounts,
    sessions,
    failedSignIns24h: failed!.n,
    policy: {
      sessionHours: config.sessionHours,
      lockoutAttempts: config.lockout.attempts,
      lockoutMinutes: config.lockout.lockMinutes,
      resetLinkMinutes: config.resetMinutes,
      invitationHours: config.invitationHours,
      codeStepMinutes: MFA_TICKET_MINUTES,
    },
  };
}

api.get('/platform/security-settings', { auth: 'platform', summary: 'Security settings, the policies in force and where the administrators stand' }, async ({ db }) => ok(await securityOverview(db)));

api.put(
  '/platform/security-settings',
  { auth: 'platform', summary: 'Change the security settings', body: z.object({ requireAdminMfa: z.boolean() }).strict() },
  async ({ db, admin, body, req }) => {
    const before = await securitySettings(db);
    await db.query(
      `INSERT INTO security_settings (id, require_admin_mfa, updated_by, updated_at) VALUES (true, $1, $2, now())
       ON CONFLICT (id) DO UPDATE SET require_admin_mfa = EXCLUDED.require_admin_mfa, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [body.requireAdminMfa, admin.id],
    );
    if (before.requireAdminMfa !== body.requireAdminMfa)
      await audit(db, req, { projectId: null, action: 'platform.security_settings_changed', resource: 'platform', resourceId: null, actor: platformActor(admin), details: { requireAdminMfa: body.requireAdminMfa } });
    return ok(await securityOverview(db), 'Security settings saved');
  },
);

/* ---------------------------------------------------------------------------------------------------- security log */

/* The kinds the security log filters by (the page offers the same ones). */
const SECURITY_KINDS = {
  signins: `l.action IN ('staff.login', 'staff.logout', 'staff.login_failed', 'staff.mfa_failed', 'staff.login_no_project')`,
  failed: `l.action IN ('staff.login_failed', 'staff.mfa_failed', 'staff.login_no_project')`,
  accounts: `l.action IN ('project.admin_account_created', 'project.admin_deleted', 'project.admin_added', 'project.admin_updated', 'project.admin_account_activated',
    'project.admin_account_deactivated', 'project.admin_account_suspended', 'project.admin_activated', 'project.admin_deactivated', 'project.admin_locked', 'project.admin_unlocked')`,
  roles: `(l.action LIKE 'admin\\_role.%' OR l.action IN ('project.admin_role_changed', 'member.roles_changed'))`,
  passwords: `l.action IN ('staff.password_changed', 'staff.password_reset_requested', 'staff.password_reset', 'project.admin_credentials_reset', 'project.admin_password_set',
    'project.admin_password_change_forced', 'project.admin_credentials_revoked', 'member.password_reset_sent')`,
  sessions: `l.action IN ('staff.logout', 'project.admin_signed_out', 'project.admin_session_revoked', 'project.admins_signed_out_all', 'member.signed_out', 'member.session_ended')`,
  two_factor: `(l.action LIKE 'staff.mfa\\_%' OR l.action LIKE 'staff.recovery\\_%' OR l.action IN ('project.admin_mfa_reset', 'member.mfa_reset'))`,
  settings: `l.action = 'platform.security_settings_changed'`,
} as const;
type SecurityKind = keyof typeof SECURITY_KINDS;
const ANY_SECURITY = Object.values(SECURITY_KINDS).map((c) => `(${c})`).join(' OR ');
const FAILED = `(l.action LIKE '%\\_failed' OR l.action = 'staff.login_no_project')`;
/* The account a record is about: the user itself, or the user of a membership or session. */
const SECURITY_FROM = `FROM audit_logs l LEFT JOIN projects p ON p.id = l.project_id
  LEFT JOIN users tu ON tu.id::text = CASE WHEN l.resource = 'user' THEN l.resource_id WHEN l.resource IN ('membership', 'session') THEN l.details->>'userId' END`;

api.get(
  '/platform/security-log',
  {
    auth: 'platform',
    summary: 'Security log: sign-ins, failed attempts, accounts, roles, passwords, sessions and two-factor events, newest first',
    query: listQuery(['created_at'] as const).extend({
      kind: z.enum(Object.keys(SECURITY_KINDS) as [SecurityKind, ...SecurityKind[]]).optional(),
      status: z.enum(['success', 'failed']).optional(),
      /* admins: about Project Administrators (and platform-wide events); all: every staff account. */
      scope: z.enum(['admins', 'all']).default('admins'),
      userId: uuid('Account').optional(),
      from: z.string().datetime({ offset: true }).optional(),
      to: z.string().datetime({ offset: true }).optional(),
    }),
  },
  async ({ db, query }) => {
    const where = [`(${query.kind ? SECURITY_KINDS[query.kind] : ANY_SECURITY})`];
    const params: unknown[] = [];
    const add = (sql: (n: string) => string, value: unknown) => {
      params.push(value);
      where.push(sql(`$${params.length}`));
    };
    if (query.scope === 'admins') where.push(`(tu.id IS NULL OR ${projectAdminSql('tu')})`);
    if (query.status) where.push(query.status === 'failed' ? FAILED : `NOT ${FAILED}`);
    if (query.userId) add((n) => `tu.id = ${n}`, query.userId);
    if (query.from) add((n) => `l.created_at >= ${n}`, query.from);
    if (query.to) add((n) => `l.created_at < ${n}`, query.to);
    if (query.search)
      add(
        (n) => `(l.actor_label ILIKE ${n} OR tu.name ILIKE ${n} OR tu.email ILIKE ${n} OR l.ip ILIKE ${n} OR p.name ILIKE ${n}
                 OR l.details->>'email' ILIKE ${n} OR l.details->>'name' ILIKE ${n})`,
        contains(query.search),
      );
    const w = where.join(' AND ');
    const total = (await one<{ n: number }>(`SELECT count(*)::int AS n ${SECURITY_FROM} WHERE ${w}`, params, db))!.n;
    const list = await rows<{ user_agent: string | null }>(
      `SELECT l.id, l.created_at, l.action, l.actor_kind, l.actor_id, l.actor_label, l.project_id, p.name AS project_name, l.details, l.ip, l.user_agent,
              tu.id AS user_id, tu.name AS user_name, tu.email AS user_email, ${FAILED} AS failed
       ${SECURITY_FROM} WHERE ${w} ORDER BY l.created_at DESC, l.id DESC LIMIT ${query.limit} OFFSET ${offset(query)}`,
      params,
      db,
    );
    return ok(withDevice(list), 'Security log', pageMeta(query, total));
  },
);
