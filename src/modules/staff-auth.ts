import { z } from 'zod';
import { config } from '../config';
import { one, rows, withSystem, type Db } from '../db/pool';
import { Api } from '../http/api';
import { AppError } from '../http/errors';
import { ok } from '../http/respond';
import { issueUserToken, resetUrl, revokeUserSessions } from '../identity/users';
import { hashPassword, passwordMatches, passwordSchema } from '../lib/passwords';
import { email, text, uuid } from '../lib/text';
import { hashOneTime, signToken } from '../lib/tokens';
import { audit, staffActor } from '../services/audit';
import { sendMail, systemMail } from '../services/mailer';
import { PERMISSIONS } from '../rbac/permissions';
import { LIMIT_COLUMNS, PLAN_JOIN, subscriptionOf } from '../subscriptions/plans';

/*
 * The common login of every project administrator and staff member (/manage). One identity per e-mail; the session holds
 * the active project, chosen automatically when there is one eligible membership and from a selector when there are
 * several. Switching re-checks the membership and issues a new token bound to the new project.
 */
export const staffAuthApi = new Api('Staff sign-in');
const api = staffAuthApi;
const WRONG = 'Incorrect email or password.';

/* The projects a user may work in now: active membership of an active, unexpired project. */
export async function eligibleProjects(db: Db, userId: string) {
  return rows<{ id: string; name: string; code: string; slug: string; roles: string[] }>(
    `SELECT p.id, p.name, p.code, p.slug,
            coalesce(array_agg(r.name ORDER BY r.name) FILTER (WHERE r.id IS NOT NULL), '{}') AS roles
     FROM project_memberships m JOIN projects p ON p.id = m.project_id
     LEFT JOIN membership_roles mr ON mr.membership_id = m.id LEFT JOIN roles r ON r.id = mr.role_id
     WHERE m.user_id = $1 AND m.status = 'ACTIVE' AND p.status = 'ACTIVE' AND (p.expires_at IS NULL OR p.expires_at > now())
     GROUP BY p.id ORDER BY lower(p.name)`,
    [userId],
    db,
  );
}

const tokenFor = (userId: string, sessionId: string, projectId: string | null) =>
  signToken('staff', { sub: userId, sid: sessionId, ...(projectId ? { pid: projectId } : {}) }, config.sessionHours);

api.post(
  '/manage/auth/login',
  { auth: 'public', limited: true, summary: 'Staff sign-in (all projects)', body: z.object({ email, password: z.string().min(1).max(200) }).strict() },
  async ({ req, body }) => {
    const result = await withSystem(async (db) => {
      const u = await one<{ id: string; name: string; email: string; password_hash: string | null; status: string; must_change_password: boolean; locked: boolean }>(
        `SELECT id, name, email, password_hash, status, must_change_password, (locked_until IS NOT NULL AND locked_until > now()) AS locked
         FROM users WHERE email = $1 FOR UPDATE`,
        [body.email],
        db,
      );
      const match = await passwordMatches(body.password, u?.password_hash);
      if (!u || u.status !== 'ACTIVE' || u.locked || !match) {
        if (u && !u.locked && u.status === 'ACTIVE')
          await db.query(
            `UPDATE users SET failed_logins = failed_logins + 1,
               locked_until = CASE WHEN failed_logins + 1 >= $2 THEN now() + make_interval(mins => $3) END WHERE id = $1`,
            [u.id, config.lockout.attempts, config.lockout.lockMinutes],
          );
        await audit(db, req, { projectId: null, action: 'staff.login_failed', resource: 'user', resourceId: u?.id ?? null, actor: { kind: 'STAFF', id: u?.id ?? null } });
        return { error: u?.locked ? 'Too many failed attempts. Try again later.' : WRONG, status: 401 } as const;
      }
      const projects = await eligibleProjects(db, u.id);
      if (!projects.length) {
        await audit(db, req, { projectId: null, action: 'staff.login_no_project', resource: 'user', resourceId: u.id, actor: staffActor(u) });
        return { error: 'Your account has no access to an active project. Contact your administrator.', status: 403 } as const;
      }
      await db.query(`UPDATE users SET failed_logins = 0, locked_until = NULL, last_login_at = now() WHERE id = $1`, [u.id]);
      const chosen = projects.length === 1 ? projects[0]!.id : null;
      const s = await one<{ id: string }>(
        `INSERT INTO staff_sessions (user_id, project_id, expires_at, ip, user_agent)
         VALUES ($1, $2, now() + make_interval(mins => $3), $4, $5) RETURNING id`,
        [u.id, chosen, Math.round(config.sessionHours * 60), req.ip ?? null, req.header('user-agent')?.slice(0, 300) ?? null],
        db,
      );
      await audit(db, req, { projectId: chosen, action: 'staff.login', resource: 'user', resourceId: u.id, actor: staffActor(u) });
      const { token, expiresAt } = tokenFor(u.id, s!.id, chosen);
      return {
        token,
        expiresAt,
        user: { id: u.id, name: u.name, email: u.email, mustChangePassword: u.must_change_password },
        projects,
        activeProjectId: chosen,
      };
    });
    if ('error' in result) throw result.status === 403 ? AppError.forbidden(result.error, 'NO_PROJECTS') : AppError.unauthorized(result.error);
    return ok(result, 'Signed in');
  },
);

api.get('/manage/auth/me', { auth: 'staff-identity', summary: 'The signed-in user, eligible projects and the active one' }, async ({ db, user }) => {
  const projects = await eligibleProjects(db, user.id);
  return ok({
    user: { id: user.id, name: user.name, email: user.email, mustChangePassword: user.mustChangePassword },
    projects,
    activeProjectId: projects.some((p) => p.id === user.sessionProjectId) ? user.sessionProjectId : null,
  });
});

api.post(
  '/manage/auth/select-project',
  { auth: 'staff-identity', summary: 'Choose or switch the active project', body: z.object({ projectId: uuid('Project') }).strict() },
  async ({ db, user, body, req }) => {
    const projects = await eligibleProjects(db, user.id);
    const p = projects.find((x) => x.id === body.projectId);
    /* Not a member (or inactive): the same answer as a project that does not exist. */
    if (!p) throw AppError.forbidden('You do not have access to this project.');
    await db.query(`UPDATE staff_sessions SET project_id = $2 WHERE id = $1`, [user.sessionId, p.id]);
    await audit(db, req, {
      projectId: p.id,
      action: user.sessionProjectId ? 'staff.project_switched' : 'staff.project_selected',
      resource: 'project',
      resourceId: p.id,
      actor: staffActor(user),
      details: { from: user.sessionProjectId },
    });
    const { token, expiresAt } = tokenFor(user.id, user.sessionId, p.id);
    return ok({ token, expiresAt, project: p }, 'Project selected');
  },
);

api.post('/manage/auth/logout', { auth: 'staff-identity', summary: 'Sign out' }, async ({ db, user }) => {
  await db.query(`UPDATE staff_sessions SET revoked_at = now() WHERE id = $1`, [user.sessionId]);
  return ok(null, 'Signed out');
});

api.post(
  '/manage/auth/password',
  {
    auth: 'staff-identity',
    limited: true,
    summary: 'Change own password (also a temporary one)',
    body: z.object({ currentPassword: z.string().min(1).max(200), newPassword: passwordSchema }).strict(),
  },
  async ({ db, user, body, req }) => {
    const row = await one<{ password_hash: string | null }>(`SELECT password_hash FROM users WHERE id = $1`, [user.id], db);
    if (!(await passwordMatches(body.currentPassword, row?.password_hash)))
      throw AppError.validation([{ field: 'body.currentPassword', message: 'Current password is not correct' }]);
    if (body.currentPassword === body.newPassword)
      throw AppError.validation([{ field: 'body.newPassword', message: 'Choose a password different from the current one' }]);
    await db.query(`UPDATE users SET password_hash = $2, must_change_password = false, password_changed_at = now() WHERE id = $1`, [
      user.id,
      await hashPassword(body.newPassword),
    ]);
    await revokeUserSessions(db, user.id, user.sessionId);
    await audit(db, req, { projectId: null, action: 'staff.password_changed', resource: 'user', resourceId: user.id, actor: staffActor(user) });
    return ok(null, 'Password changed');
  },
);

/* Always the same answer, whether or not the e-mail has an account. */
api.post(
  '/manage/auth/forgot-password',
  { auth: 'public', limited: true, summary: 'E-mail a password reset link', body: z.object({ email }).strict() },
  async ({ body, req }) => {
    const link = await withSystem(async (db) => {
      const u = await one<{ id: string; name: string; email: string; status: string }>(`SELECT id, name, email, status FROM users WHERE email = $1`, [body.email], db);
      if (!u || u.status !== 'ACTIVE') return null;
      const token = await issueUserToken(db, u.id, 'RESET');
      const url = resetUrl(token);
      db.afterCommit(() => sendMail(systemMail.passwordReset(u.email, u.name, url)));
      await audit(db, req, { projectId: null, action: 'staff.password_reset_requested', resource: 'user', resourceId: u.id, actor: staffActor(u) });
      return url;
    });
    void link;
    return ok(null, 'If an account exists for this e-mail, a reset link has been sent.');
  },
);

async function tokenRow(db: Db, token: string, kind: 'INVITE' | 'RESET') {
  return one<{ id: string; user_id: string; name: string; email: string; status: string }>(
    `SELECT t.id, t.user_id, u.name, u.email, u.status FROM user_tokens t JOIN users u ON u.id = t.user_id
     WHERE t.token_hash = $1 AND t.kind = $2 AND t.used_at IS NULL AND t.expires_at > now() FOR UPDATE OF t`,
    [hashOneTime(token), kind],
    db,
  );
}
const tokenBody = z.string().min(20).max(200);
const INVALID_LINK = 'This link is not valid or has expired. Ask for a new one.';

/*
 * An invitation link that was used and whose account is active now: it was accepted (the page refreshed, Back pressed, the
 * e-mail opened again). The answer says so and grants nothing: no session, no second acceptance. A link replaced by a newer
 * one while the account is still invited stays "not valid".
 */
async function inviteAccepted(token: string): Promise<boolean> {
  const r = await withSystem((db) =>
    one(
      `SELECT 1 FROM user_tokens t JOIN users u ON u.id = t.user_id
       WHERE t.token_hash = $1 AND t.kind = 'INVITE' AND t.used_at IS NOT NULL AND u.status = 'ACTIVE'`,
      [hashOneTime(token)],
      db,
    ),
  );
  return !!r;
}
const alreadyAccepted = () =>
  AppError.conflict('This invitation has already been accepted. Sign in with your e-mail and the password you chose.', 'INVITATION_ACCEPTED');

api.post(
  '/manage/auth/reset-password',
  { auth: 'public', limited: true, summary: 'Set a new password with a reset link', body: z.object({ token: tokenBody, password: passwordSchema }).strict() },
  async ({ body, req }) => {
    const done = await withSystem(async (db) => {
      const t = await tokenRow(db, body.token, 'RESET');
      if (!t || t.status === 'INACTIVE') return false;
      await db.query(`UPDATE user_tokens SET used_at = now() WHERE id = $1`, [t.id]);
      await db.query(
        `UPDATE users SET password_hash = $2, must_change_password = false, password_changed_at = now(), failed_logins = 0, locked_until = NULL,
           status = CASE WHEN status = 'INVITED' THEN 'ACTIVE' ELSE status END WHERE id = $1`,
        [t.user_id, await hashPassword(body.password)],
      );
      await revokeUserSessions(db, t.user_id);
      await audit(db, req, { projectId: null, action: 'staff.password_reset', resource: 'user', resourceId: t.user_id, actor: { kind: 'STAFF', id: t.user_id, label: t.email } });
      return true;
    });
    if (!done) throw AppError.badRequest(INVALID_LINK);
    return ok(null, 'Password changed. You can sign in now.');
  },
);

api.post(
  '/manage/auth/invitation',
  { auth: 'public', limited: true, summary: 'Who an invitation link is for', body: z.object({ token: tokenBody }).strict() },
  async ({ body }) => {
    const t = await withSystem((db) => tokenRow(db, body.token, 'INVITE'));
    if (!t) throw (await inviteAccepted(body.token)) ? alreadyAccepted() : AppError.badRequest(INVALID_LINK);
    const projects = await withSystem((db) =>
      rows<{ name: string }>(
        `SELECT p.name FROM project_memberships m JOIN projects p ON p.id = m.project_id WHERE m.user_id = $1 AND m.status = 'ACTIVE' ORDER BY p.name`,
        [t.user_id],
        db,
      ),
    );
    return ok({ name: t.name, email: t.email, projects: projects.map((p) => p.name) });
  },
);

api.post(
  '/manage/auth/accept-invitation',
  {
    auth: 'public',
    limited: true,
    summary: 'Accept an invitation: choose a password',
    body: z.object({ token: tokenBody, name: text('Name', 150).optional(), password: passwordSchema }).strict(),
  },
  async ({ body, req }) => {
    const done = await withSystem(async (db) => {
      const t = await tokenRow(db, body.token, 'INVITE');
      if (!t || t.status === 'INACTIVE') return false;
      await db.query(`UPDATE user_tokens SET used_at = now() WHERE id = $1`, [t.id]);
      await db.query(
        `UPDATE users SET password_hash = $2, status = 'ACTIVE', must_change_password = false, password_changed_at = now(),
           name = coalesce($3, name) WHERE id = $1`,
        [t.user_id, await hashPassword(body.password), body.name ?? null],
      );
      await audit(db, req, { projectId: null, action: 'staff.invitation_accepted', resource: 'user', resourceId: t.user_id, actor: { kind: 'STAFF', id: t.user_id, label: t.email } });
      return true;
    });
    if (!done) throw (await inviteAccepted(body.token)) ? alreadyAccepted() : AppError.badRequest(INVALID_LINK);
    return ok(null, 'Invitation accepted. You can sign in now.');
  },
);

/* The active project as the workspace shows it: the member's permissions decide the sidebar, buttons and routes. */
api.get('/manage/context', { auth: 'staff', allowPasswordChange: true, summary: 'Active project, roles and permissions' }, async ({ db, staff }) => {
  const project = await one(
    `SELECT p.id, p.code, p.name, p.slug, p.description, p.timezone, p.settings, p.default_form_id, p.expires_at, ${LIMIT_COLUMNS}
     FROM projects p ${PLAN_JOIN} WHERE p.id = $1`,
    [staff.project.id],
    db,
  );
  return ok({
    user: { id: staff.id, name: staff.name, email: staff.email, mustChangePassword: staff.mustChangePassword },
    project,
    membershipId: staff.membershipId,
    roles: staff.access.roles.map((r) => ({ id: r.id, name: r.name, systemKey: r.systemKey, recordScope: r.recordScope })),
    permissions: [...staff.access.permissions].sort(),
    isProjectAdmin: staff.access.isProjectAdmin,
    assignedOnly: staff.access.assignedOnly,
    /* The subscription plan (null: none, every module): the workspace hides what the plan leaves out. */
    plan: staff.plan ? { id: staff.plan.id, name: staff.plan.name, features: staff.plan.features } : null,
  });
});

/* The project's subscription (only when it has a plan): the plan, what it includes, its expiry and the use of each limit. */
api.get('/manage/subscription', { auth: 'staff', permission: 'settings.view', summary: "The project's subscription plan, expiry and usage" }, async ({ db, staff }) => {
  if (!staff.plan) throw AppError.notFound('This project has no subscription plan.');
  return ok(await subscriptionOf(db, staff.project.id));
});

api.get('/manage/permissions', { auth: 'staff', permission: 'roles.view', summary: 'The permission catalogue' }, async () => ok(PERMISSIONS));
