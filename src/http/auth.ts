import type { Request } from 'express';
import { one, rows, type Db } from '../db/pool';
import { readToken, type SessionClaims } from '../lib/tokens';
import { Access, type RoleGrant } from '../rbac/access';
import { PERMISSION_KEYS } from '../rbac/permissions';
import type { FieldLevel } from '../rbac/permissions';
import { expiredMessage, expiredSql, projectPlan, type ProjectPlan } from '../subscriptions/plans';
import { AppError } from './errors';

/*
 * Who is calling, checked against the database on every request. A signed token only names a session; the session row,
 * the account, the membership, the project and the permissions are looked up each time, so revocation, deactivation and
 * permission changes take effect for sessions that already exist.
 */
const SIGN_IN = 'Please sign in to continue.';

export const bearer = (req: Request): string | null => {
  const [scheme, value] = (req.header('authorization') ?? '').split(' ');
  return scheme?.toLowerCase() === 'bearer' && value ? value : null;
};

export function claimsOf(req: Request, audience: 'platform' | 'staff' | 'candidate'): SessionClaims {
  const token = bearer(req);
  if (!token) throw AppError.unauthorized(SIGN_IN);
  return readToken(audience, token);
}

/* --------------------------------------------------------------------------------------------------------- platform */

export interface PlatformAdmin {
  id: string;
  email: string;
  name: string;
  sessionId: string;
}

export async function loadPlatformAdmin(db: Db, claims: SessionClaims): Promise<PlatformAdmin> {
  const row = await one<{
    id: string;
    email: string;
    name: string;
    status: string;
    live: boolean;
  }>(
    `SELECT a.id, a.email, a.name, a.status,
            (s.revoked_at IS NULL AND s.expires_at > now()) AS live
     FROM platform_sessions s JOIN platform_admins a ON a.id = s.admin_id
     WHERE s.id = $1 AND s.admin_id = $2`,
    [claims.sid, claims.sub],
    db,
  );
  if (!row || !row.live || row.status !== 'ACTIVE') throw AppError.unauthorized(SIGN_IN);
  return { id: row.id, email: row.email, name: row.name, sessionId: claims.sid };
}

/* ------------------------------------------------------------------------------------------------------------ staff */

export interface StaffUser {
  id: string;
  email: string;
  name: string;
  sessionId: string;
  mustChangePassword: boolean;
  /* The session's active project (null until one is chosen). */
  sessionProjectId: string | null;
}

export interface ProjectContext {
  id: string;
  code: string;
  name: string;
  slug: string;
  timezone: string;
  settings: Record<string, unknown>;
}

export interface StaffContext extends StaffUser {
  project: ProjectContext;
  membershipId: string;
  access: Access;
  /* The project's subscription plan (null: none, every module). */
  plan: ProjectPlan | null;
  /* A Project Administrator with an admin role of the Super Admin instead of the built-in Full access. */
  adminLimited: boolean;
  /* What a Project Administrator's admin role (Full access included) leaves out; empty for everyone else. */
  adminWithheld: ReadonlySet<string>;
}

export async function loadStaffUser(db: Db, claims: SessionClaims): Promise<StaffUser> {
  const row = await one<{
    id: string;
    email: string;
    name: string;
    status: string;
    must_change_password: boolean;
    project_id: string | null;
    live: boolean;
  }>(
    `SELECT u.id, u.email, u.name, u.status, u.must_change_password, s.project_id,
            (s.revoked_at IS NULL AND s.expires_at > now()) AS live
     FROM staff_sessions s JOIN users u ON u.id = s.user_id
     WHERE s.id = $1 AND s.user_id = $2`,
    [claims.sid, claims.sub],
    db,
  );
  if (!row || !row.live || row.status !== 'ACTIVE') throw AppError.unauthorized(SIGN_IN);
  await db.query(`UPDATE staff_sessions SET last_seen_at = now() WHERE id = $1 AND last_seen_at < now() - interval '5 minutes'`, [
    claims.sid,
  ]);
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    sessionId: claims.sid,
    mustChangePassword: row.must_change_password,
    sessionProjectId: row.project_id,
  };
}

/*
 * A role's grants as the database has them now; the Project Administrator role has every permission of the catalogue.
 * `blocked`: permissions the project's plan takes away (its left-out modules), from every role.
 */
export async function loadRoles(db: Db, membershipId: string, blocked: ReadonlySet<string> = new Set()): Promise<RoleGrant[]> {
  const list = await rows<{
    id: string;
    name: string;
    system_key: string | null;
    field_access: Record<string, Record<string, FieldLevel>>;
    record_scope: 'ALL' | 'ASSIGNED';
    form_ids: string[] | null;
    export_exclude: Record<string, string[]>;
    perms: string[] | null;
  }>(
    `SELECT r.id, r.name, r.system_key, r.field_access, r.record_scope, r.form_ids, r.export_exclude,
            array_remove(array_agg(rp.permission_key), NULL) AS perms
     FROM membership_roles mr
     JOIN roles r ON r.id = mr.role_id
     LEFT JOIN role_permissions rp ON rp.role_id = r.id
     WHERE mr.membership_id = $1
     GROUP BY r.id`,
    [membershipId],
    db,
  );
  return list.map((r) => ({
    id: r.id,
    name: r.name,
    systemKey: r.system_key,
    permissions: new Set([...(r.system_key === 'project_admin' ? PERMISSION_KEYS : (r.perms ?? []))].filter((k) => !blocked.has(k))),
    fieldAccess: r.field_access ?? {},
    recordScope: r.record_scope,
    /* The Project Administrator role is never narrowed. */
    formIds: r.system_key === 'project_admin' ? null : r.form_ids,
    exportExclude: r.system_key === 'project_admin' ? {} : (r.export_exclude ?? {}),
  }));
}

/* The admin role of a membership's user (aliases m and u): whether they are a Project Administrator here, and what it allows. */
const ADMIN_ROLE_COLUMNS = `u.admin_role_id,
  EXISTS (SELECT 1 FROM membership_roles mr JOIN roles r ON r.id = mr.role_id WHERE mr.membership_id = m.id AND r.system_key = 'project_admin') AS is_admin,
  (SELECT array_agg(ap.permission_key) FROM admin_role_permissions ap WHERE ap.role_id = u.admin_role_id) AS admin_perms,
  (SELECT f.withheld FROM full_access_settings f) AS full_access_withheld`;
interface AdminRoleRow {
  admin_role_id: string | null;
  is_admin: boolean;
  admin_perms: string[] | null;
  /* What the Super Admin took out of the built-in Full access (null: nothing). */
  full_access_withheld: string[] | null;
}

/*
 * What no role of a membership may grant: what the project's plan leaves out and, for a Project Administrator, everything
 * their admin role does not allow (`withheld`) — an admin role of the Super Admin, or Full access where it was narrowed.
 * The limit holds through every role of the membership: a project role they made or were given cannot lift them above it.
 */
function blockedFor(plan: ProjectPlan | null, row: AdminRoleRow): { blocked: Set<string>; limited: boolean; withheld: Set<string> } {
  const limited = row.is_admin && row.admin_role_id !== null;
  const allowed = new Set(row.admin_perms ?? []);
  const withheld = new Set(!row.is_admin ? [] : limited ? [...PERMISSION_KEYS].filter((k) => !allowed.has(k)) : (row.full_access_withheld ?? []));
  return { blocked: new Set([...(plan?.blocked ?? []), ...withheld]), limited, withheld };
}

/* A membership's authority now, outside a request (background jobs): the same rules as loadStaffContext. */
export async function loadMemberAccess(
  db: Db,
  membershipId: string,
  plan: ProjectPlan | null,
): Promise<Pick<StaffContext, 'access' | 'adminLimited' | 'adminWithheld'>> {
  const row = await one<AdminRoleRow>(`SELECT ${ADMIN_ROLE_COLUMNS} FROM project_memberships m JOIN users u ON u.id = m.user_id WHERE m.id = $1`, [membershipId], db);
  const { blocked, limited, withheld } = blockedFor(plan, row ?? { admin_role_id: null, is_admin: false, admin_perms: null, full_access_withheld: null });
  return { access: new Access(await loadRoles(db, membershipId, blocked)), adminLimited: limited, adminWithheld: withheld };
}

/*
 * The staff context of a request in the session's project (inside the tenant transaction of that project): the session's
 * project must be the token's, the membership and the project active, the project not expired.
 */
export async function loadStaffContext(db: Db, claims: SessionClaims, user: StaffUser): Promise<StaffContext> {
  if (!claims.pid || user.sessionProjectId !== claims.pid)
    throw AppError.unauthorized('Choose a project to continue.', 'PROJECT_REQUIRED');
  const row = await one<{
    membership_id: string;
    m_status: string;
    p_status: string;
    expired: boolean;
    code: string;
    name: string;
    slug: string;
    timezone: string;
    settings: Record<string, unknown>;
    expires_at: Date | null;
    plan_id: string | null;
    plan_name: string | null;
    plan_features: Record<string, unknown> | null;
  } & AdminRoleRow>(
    `SELECT m.id AS membership_id, m.status AS m_status, p.status AS p_status,
            ${expiredSql('p')} AS expired, p.code, p.name, p.slug, p.timezone, p.settings,
            p.expires_at, p.plan_id, sp.name AS plan_name, sp.features AS plan_features, ${ADMIN_ROLE_COLUMNS}
     FROM project_memberships m JOIN projects p ON p.id = m.project_id JOIN users u ON u.id = m.user_id
     LEFT JOIN subscription_plans sp ON sp.id = p.plan_id
     WHERE m.project_id = $1 AND m.user_id = $2`,
    [claims.pid, user.id],
    db,
  );
  if (!row || row.m_status !== 'ACTIVE')
    throw AppError.forbidden('You no longer have access to this project.', 'MEMBERSHIP_INACTIVE');
  if (row.p_status !== 'ACTIVE') throw AppError.forbidden(expiredMessage(null, null, row.timezone), 'PROJECT_INACTIVE');
  /* An expired subscription (or expiry date) closes the workspace until a Super Admin renews it. */
  if (row.expired) throw AppError.forbidden(expiredMessage(row.plan_name, row.expires_at, row.timezone), 'PROJECT_INACTIVE');
  const plan = projectPlan(row);
  const { blocked, limited, withheld } = blockedFor(plan, row);
  const roles = await loadRoles(db, row.membership_id, blocked);
  return {
    ...user,
    project: { id: claims.pid, code: row.code, name: row.name, slug: row.slug, timezone: row.timezone, settings: row.settings },
    membershipId: row.membership_id,
    access: new Access(roles),
    plan,
    adminLimited: limited,
    adminWithheld: withheld,
  };
}

/* -------------------------------------------------------------------------------------------------------- candidate */

export interface Candidate {
  id: string;
  projectId: string;
  name: string | null;
  email: string | null;
  mobile: string | null;
}

/* The signed-in candidate of the given project (a token of another project is no candidate here). */
export async function loadCandidate(db: Db, req: Request, projectId: string): Promise<Candidate | null> {
  const token = bearer(req);
  if (!token) return null;
  const claims = readToken('candidate', token);
  if (claims.pid !== projectId) throw AppError.unauthorized(SIGN_IN);
  const row = await one<Candidate & { status: string; session_version: number }>(
    `SELECT id, project_id AS "projectId", name, email, mobile, status, session_version
     FROM candidates WHERE id = $1 AND project_id = $2`,
    [claims.sub, projectId],
    db,
  );
  if (!row || row.status !== 'ACTIVE' || row.session_version !== claims.sv) throw AppError.unauthorized(SIGN_IN);
  return { id: row.id, projectId: row.projectId, name: row.name, email: row.email, mobile: row.mobile };
}
