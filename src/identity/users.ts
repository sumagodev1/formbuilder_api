import { config } from '../config';
import { one, rows, type Db, type TxClient } from '../db/pool';
import { AppError } from '../http/errors';
import { limitError, projectLimits } from '../subscriptions/plans';
import { hashPassword } from '../lib/passwords';
import { hashOneTime, newOneTimeToken } from '../lib/tokens';
import { sendMail, systemMail } from '../services/mailer';
import { securityMail } from '../notifications/service';

/*
 * Global staff identities (one per normalised e-mail) and their project memberships. Adding someone who already has an
 * account links the same identity to one more project; two accounts are never merged. Removing a membership never removes
 * the identity or touches other projects.
 */
export interface NewMember {
  name: string;
  email: string;
  /* invite = an e-mailed link to set a password; password = a temporary password the inviter chose, to be changed at first sign-in. */
  mode: 'invite' | 'password';
  password?: string;
}

export interface MemberResult {
  userId: string;
  membershipId: string;
  created: boolean;
  /* Only where no e-mail can be sent (local development): the link, shown once to the inviter. */
  inviteUrl: string | null;
}

export const acceptUrl = (token: string) => `${config.appUrl}/manage/accept-invite#token=${token}`;
export const resetUrl = (token: string) => `${config.appUrl}/manage/reset-password#token=${token}`;

/* A one-time token of a user; earlier unused tokens of the same kind stop working. */
export async function issueUserToken(db: Db, userId: string, kind: 'INVITE' | 'RESET'): Promise<string> {
  const token = newOneTimeToken();
  const minutes = kind === 'INVITE' ? config.invitationHours * 60 : config.resetMinutes;
  await db.query(`UPDATE user_tokens SET used_at = now() WHERE user_id = $1 AND kind = $2 AND used_at IS NULL`, [userId, kind]);
  await db.query(
    `INSERT INTO user_tokens (user_id, kind, token_hash, expires_at) VALUES ($1, $2, $3, now() + make_interval(mins => $4))`,
    [userId, kind, hashOneTime(token), minutes],
  );
  return token;
}

/* Finds or creates the identity and adds an ACTIVE membership of the project with the given roles (same project only). */
export async function addMember(
  db: TxClient,
  projectId: string,
  projectName: string,
  m: NewMember,
  roleIds: string[],
  invitedBy: string | null,
): Promise<MemberResult> {
  const email = m.email.trim().toLowerCase();
  let user = await one<{ id: string; name: string; status: string }>(`SELECT id, name, status FROM users WHERE email = $1 FOR UPDATE`, [email], db);
  let created = false;
  let inviteToken: string | null = null;
  if (!user) {
    if (m.mode === 'password') {
      if (!m.password) throw AppError.validation([{ field: 'body.password', message: 'Temporary password is required' }]);
      user = await one<{ id: string; name: string; status: string }>(
        `INSERT INTO users (email, name, password_hash, status, must_change_password, password_changed_at)
         VALUES ($1, $2, $3, 'ACTIVE', true, now()) RETURNING id, name, status`,
        [email, m.name, await hashPassword(m.password)],
        db,
      );
    } else {
      user = await one<{ id: string; name: string; status: string }>(
        `INSERT INTO users (email, name, status) VALUES ($1, $2, 'INVITED') RETURNING id, name, status`,
        [email, m.name],
        db,
      );
      inviteToken = await issueUserToken(db, user!.id, 'INVITE');
    }
    created = true;
  } else if (user.status === 'INVITED') {
    /* Invited before (to another project) and not accepted yet: a fresh link. */
    inviteToken = await issueUserToken(db, user.id, 'INVITE');
  }
  const existing = await one<{ id: string }>(`SELECT id FROM project_memberships WHERE project_id = $1 AND user_id = $2`, [projectId, user!.id], db);
  if (existing) throw AppError.conflict('This person is already a member of the project.');

  await checkUserLimit(db, projectId);

  const membership = await one<{ id: string }>(
    `INSERT INTO project_memberships (project_id, user_id, status, invited_by) VALUES ($1, $2, 'ACTIVE', $3) RETURNING id`,
    [projectId, user!.id, invitedBy],
    db,
  );
  for (const roleId of roleIds)
    await db.query(`INSERT INTO membership_roles (project_id, membership_id, role_id) VALUES ($1, $2, $3)`, [projectId, membership!.id, roleId]);

  const name = user!.name;
  /* The project's own wording when it has one; the secure link is always the server's. */
  const mail = inviteToken
    ? ((await securityMail(db, projectId, 'USER_INVITATION', email, { 'project.name': projectName, 'member.name': name }, { link: acceptUrl(inviteToken), linkLabel: 'Accept invitation' })) ??
      systemMail.invitation(email, name, projectName, acceptUrl(inviteToken)))
    : systemMail.addedToProject(email, name, projectName, `${config.appUrl}/manage/login`);
  db.afterCommit(() => sendMail(mail));
  /* Development without SMTP: the inviter gets the link once (it is never stored in clear). */
  const showLink = !config.smtp.host && inviteToken !== null;
  return { userId: user!.id, membershipId: membership!.id, created, inviteUrl: showLink ? acceptUrl(inviteToken!) : null };
}

/* Ends every session of a user (password change, deactivation of the identity). */
export const revokeUserSessions = (db: Db, userId: string, exceptSessionId?: string) =>
  db.query(`UPDATE staff_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL AND id IS DISTINCT FROM $2`, [
    userId,
    exceptSessionId ?? null,
  ]);

/* Active members of a project who hold the Project Administrator role. */
export async function activeAdminCount(db: Db, projectId: string, excludingMembershipId?: string): Promise<number> {
  const r = await one<{ n: number }>(
    `SELECT count(DISTINCT m.id) AS n
     FROM project_memberships m
     JOIN membership_roles mr ON mr.membership_id = m.id
     JOIN roles r ON r.id = mr.role_id AND r.system_key = 'project_admin'
     JOIN users u ON u.id = m.user_id
     WHERE m.project_id = $1 AND m.status = 'ACTIVE' AND u.status <> 'INACTIVE' AND m.id IS DISTINCT FROM $2`,
    [projectId, excludingMembershipId ?? null],
    db,
  );
  return r?.n ?? 0;
}

export async function projectAdminRoleId(db: Db, projectId: string): Promise<string> {
  const r = await one<{ id: string }>(`SELECT id FROM roles WHERE project_id = $1 AND system_key = 'project_admin'`, [projectId], db);
  if (!r) throw new Error('project has no administrator role');
  return r.id;
}

/* Members of a project with their roles (for lists). */
export async function membersOf(db: Db, projectId: string) {
  return rows<{
    membership_id: string;
    user_id: string;
    name: string;
    email: string;
    user_status: string;
    status: string;
    last_login_at: Date | null;
    created_at: Date;
    roles: { id: string; name: string; system_key: string | null }[];
  }>(
    `SELECT m.id AS membership_id, u.id AS user_id, u.name, u.email, u.status AS user_status, m.status, u.last_login_at, m.created_at,
            coalesce(jsonb_agg(jsonb_build_object('id', r.id, 'name', r.name, 'system_key', r.system_key) ORDER BY r.name)
                     FILTER (WHERE r.id IS NOT NULL), '[]') AS roles
     FROM project_memberships m JOIN users u ON u.id = m.user_id
     LEFT JOIN membership_roles mr ON mr.membership_id = m.id
     LEFT JOIN roles r ON r.id = mr.role_id
     WHERE m.project_id = $1
     GROUP BY m.id, u.id
     ORDER BY lower(u.name)`,
    [projectId],
    db,
  );
}

/* The user limit of the plan (or the project): active members. Locks the project until the transaction ends. */
export async function checkUserLimit(db: Db, projectId: string): Promise<void> {
  const limits = await projectLimits(db, projectId, true);
  if (!limits.max_users) return;
  const n = (await one<{ n: number }>(`SELECT count(*)::int AS n FROM project_memberships WHERE project_id = $1 AND status = 'ACTIVE'`, [projectId], db))!.n;
  if (n >= limits.max_users) throw limitError('maxUsers', limits.max_users, limits.plan_name);
}
