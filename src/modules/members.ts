import { z } from 'zod';
import { config } from '../config';
import { one, rows, type Db } from '../db/pool';
import { Api } from '../http/api';
import type { StaffContext } from '../http/auth';
import { AppError, describeDependencies } from '../http/errors';
import { created, ok } from '../http/respond';
import { activeAdminCount, addMember, checkUserLimit, issueUserToken, membersOf, acceptUrl } from '../identity/users';
import { passwordSchema } from '../lib/passwords';
import { email, idParams, optionalText, text, uuid } from '../lib/text';
import { FIELD_LEVELS, isPermission, PERMISSIONS } from '../rbac/permissions';
import { audit, staffActor } from '../services/audit';
import { sendMail, systemMail } from '../services/mailer';

/*
 * Members and roles of the active project. A project's administrators manage only their own project's memberships and
 * roles (every query runs in the project's tenant transaction). Safeguards:
 *  - no privilege escalation: a member who is not a Project Administrator can only create, change or assign roles whose
 *    permissions they hold themselves, and never the Project Administrator role;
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

/* The roles may be given by this member: they exist in this project and grant nothing the member does not have. */
async function assertAssignable(db: Db, staff: StaffContext, ids: string[]) {
  const found = await rolesOfProject(db, ids);
  if (found.length !== new Set(ids).size) throw AppError.validation([{ field: 'body.roleIds', message: 'Unknown role' }]);
  if (staff.access.isProjectAdmin) return found;
  for (const r of found) {
    if (r.system_key === 'project_admin') throw AppError.forbidden('Only a Project Administrator can make someone a Project Administrator.');
    const extra = r.perms.filter((p) => !staff.access.can(p));
    if (extra.length) throw AppError.forbidden(`You cannot give the role "${r.name}": it has permissions you do not have.`);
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
      if (!staff.access.isProjectAdmin && (await isAdminMembership(db, m.id)))
        throw AppError.forbidden('Only a Project Administrator can deactivate a Project Administrator.');
    }
    /* Activating someone takes a place of the user limit. */
    if (body.status === 'ACTIVE' && m.status !== 'ACTIVE') await checkUserLimit(db, staff.project.id);
    await db.query(`UPDATE project_memberships SET status = $2 WHERE id = $1`, [m.id, body.status]);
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
  if (admin && !staff.access.isProjectAdmin) throw AppError.forbidden('Only a Project Administrator can remove a Project Administrator.');
  if (admin && (await activeAdminCount(db, staff.project.id, m.id)) === 0) throw AppError.conflict(LAST_ADMIN);
  const deps = [{ type: 'assigned applications', count: (await one<{ n: number }>(`SELECT count(*) AS n FROM application_assignments WHERE membership_id = $1`, [m.id], db))!.n }].filter((d) => d.count);
  if (deps.length)
    throw AppError.dependencies(`This member cannot be removed because they have ${describeDependencies(deps)}. Reassign them or deactivate the member instead.`, deps);
  await db.query(`DELETE FROM project_memberships WHERE id = $1`, [m.id]);
  await audit(db, req, { projectId: staff.project.id, action: 'member.removed', resource: 'membership', resourceId: m.id, actor: staffActor(staff), details: { userId: m.user_id, email: m.email } });
  return ok(null, 'Member removed');
});

/* ------------------------------------------------------------------------------------------------------------ roles */

const fieldAccess = z.record(z.string().uuid(), z.record(z.string().regex(/^[a-z][a-z0-9_]{0,59}$/), z.enum(FIELD_LEVELS)));
const roleBody = z
  .object({
    name: text('Role name', 80),
    description: optionalText('Description', 500),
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
  if (staff.access.isProjectAdmin) return;
  const extra = permissions.filter((p) => !staff.access.can(p));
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
