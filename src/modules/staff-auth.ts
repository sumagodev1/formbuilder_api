import type { Request } from 'express';
import { z } from 'zod';
import { config } from '../config';
import { one, rows, withSystem, type Db, type TxClient } from '../db/pool';
import { Api } from '../http/api';
import { AppError } from '../http/errors';
import { ok } from '../http/respond';
import { checkSecondFactor, clearMfa, endUserSessions, issueRecoveryCodes, mfaRequiredFor, recoveryCodesLeft, SESSION_END } from '../identity/security';
import { issueUserToken, resetUrl } from '../identity/users';
import { hashPassword, passwordMatches, passwordSchema } from '../lib/passwords';
import { email, text, uuid } from '../lib/text';
import { hashOneTime, readMfaTicket, signMfaTicket, signToken } from '../lib/tokens';
import { matchTotp, newTotpSecret, openSecret, otpauthUrl, sealSecret, toBase32 } from '../lib/totp';
import { audit, staffActor } from '../services/audit';
import { sendMail, systemMail } from '../services/mailer';
import { PERMISSIONS } from '../rbac/permissions';
import { limitColumns, PLAN_JOIN, subscriptionOf, unexpiredSql } from '../subscriptions/plans';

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
     WHERE m.user_id = $1 AND m.status = 'ACTIVE' AND p.status = 'ACTIVE' AND ${unexpiredSql('p')}
     GROUP BY p.id ORDER BY lower(p.name)`,
    [userId],
    db,
  );
}

const tokenFor = (userId: string, sessionId: string, projectId: string | null) =>
  signToken('staff', { sub: userId, sid: sessionId, ...(projectId ? { pid: projectId } : {}) }, config.sessionHours);

type Projects = Awaited<ReturnType<typeof eligibleProjects>>;
interface SigningIn {
  id: string;
  name: string;
  email: string;
  must_change_password: boolean;
}
const NO_PROJECT = 'Your account has no access to an active project. Contact your administrator.';
const lockedMessage = (byAdmin: boolean) => (byAdmin ? 'This account is locked. Contact your administrator.' : 'Too many failed attempts. Try again later.');

/* A wrong password or code: counted, and the account is locked for a while after too many (a Super Admin's lock is not touched). */
const failedAttempt = (db: Db, userId: string) =>
  db.query(
    `UPDATE users SET failed_logins = failed_logins + 1, lock_reason = NULL,
       locked_until = CASE WHEN failed_logins + 1 >= $2 THEN now() + make_interval(mins => $3) END WHERE id = $1`,
    [userId, config.lockout.attempts, config.lockout.lockMinutes],
  );

/* The sign-in is complete: the counters start again, a session is opened and recorded, its token returned. */
async function startSession(db: TxClient, req: Request, u: SigningIn, method: 'PASSWORD' | 'TOTP' | 'RECOVERY_CODE', projects: Projects) {
  await db.query(`UPDATE users SET failed_logins = 0, locked_until = NULL, lock_reason = NULL, last_login_at = now() WHERE id = $1`, [u.id]);
  const chosen = projects.length === 1 ? projects[0]!.id : null;
  const s = await one<{ id: string }>(
    `INSERT INTO staff_sessions (user_id, project_id, expires_at, ip, user_agent, auth_method)
     VALUES ($1, $2, now() + make_interval(mins => $3), $4, $5, $6) RETURNING id`,
    [u.id, chosen, Math.round(config.sessionHours * 60), req.ip ?? null, req.header('user-agent')?.slice(0, 300) ?? null, method],
    db,
  );
  await audit(db, req, { projectId: chosen, action: 'staff.login', resource: 'user', resourceId: u.id, actor: staffActor(u), details: { method } });
  const { token, expiresAt } = tokenFor(u.id, s!.id, chosen);
  return {
    token,
    expiresAt,
    user: { id: u.id, name: u.name, email: u.email, mustChangePassword: u.must_change_password },
    projects,
    activeProjectId: chosen,
  };
}

type Refusal = { error: string; status: 401 | 403 | 422 };
type MfaStep = { mfa: 'verify' | 'setup'; ticket: string; expiresAt: string };
type Session = Awaited<ReturnType<typeof startSession>>;
const refuse = (r: Refusal, field = 'body.code') =>
  r.status === 403 ? AppError.forbidden(r.error, 'NO_PROJECTS') : r.status === 422 ? AppError.validation([{ field, message: r.error }], r.error) : AppError.unauthorized(r.error);

/*
 * Password first. With two-factor authentication on, the answer is a ticket for the code (no session yet); when the
 * platform requires it and it is not set up, a ticket to set it up. Failed attempts are counted and recorded in a
 * transaction of their own, which commits before the refusal.
 */
api.post(
  '/manage/auth/login',
  { auth: 'public', limited: true, summary: 'Staff sign-in (all projects)', body: z.object({ email, password: z.string().min(1).max(200) }).strict() },
  async ({ req, body }) => {
    const result = await withSystem(async (db): Promise<Refusal | MfaStep | Session> => {
      const u = await one<SigningIn & { password_hash: string | null; status: string; locked: boolean; admin_lock: boolean; mfa_enabled: boolean }>(
        `SELECT id, name, email, password_hash, status, must_change_password, mfa_enabled,
                (locked_until IS NOT NULL AND locked_until > now()) AS locked, lock_reason IS NOT NULL AS admin_lock
         FROM users WHERE email = $1 FOR UPDATE`,
        [body.email],
        db,
      );
      const match = await passwordMatches(body.password, u?.password_hash);
      if (!u || u.status !== 'ACTIVE' || u.locked || !match) {
        if (u && !u.locked && u.status === 'ACTIVE') await failedAttempt(db, u.id);
        /* Why it failed, for the security log; never what was typed. */
        const reason = !u ? 'UNKNOWN_ACCOUNT' : u.locked ? 'LOCKED' : u.status !== 'ACTIVE' ? u.status : 'WRONG_PASSWORD';
        await audit(db, req, { projectId: null, action: 'staff.login_failed', resource: 'user', resourceId: u?.id ?? null, actor: { kind: 'STAFF', id: u?.id ?? null }, details: { reason } });
        return { error: u?.locked ? lockedMessage(u.admin_lock) : WRONG, status: 401 } satisfies Refusal;
      }
      const projects = await eligibleProjects(db, u.id);
      if (!projects.length) {
        await audit(db, req, { projectId: null, action: 'staff.login_no_project', resource: 'user', resourceId: u.id, actor: staffActor(u) });
        return { error: NO_PROJECT, status: 403 } satisfies Refusal;
      }
      if (u.mfa_enabled) return { mfa: 'verify', ...signMfaTicket(u.id, 'verify') };
      if (await mfaRequiredFor(db, u.id)) return { mfa: 'setup', ...signMfaTicket(u.id, 'setup') };
      return startSession(db, req, u, 'PASSWORD', projects);
    });
    if ('error' in result) throw refuse(result);
    if ('mfa' in result) return ok(result, result.mfa === 'verify' ? 'Enter the code of your authenticator app' : 'Set up two-factor authentication to continue');
    return ok(result, 'Signed in');
  },
);

/* ------------------------------------------------------------------------------------- two-factor authentication */

const ticketBody = z.string().min(20).max(2000);
const codeBody = z.string().trim().min(6, 'Enter the 6-digit code').max(20);
const WRONG_CODE = 'The code is not correct. Enter the current code of your authenticator app.';
const EXPIRED = 'Your sign-in has expired. Please sign in again.';

interface MfaUser extends SigningIn {
  status: string;
  locked: boolean;
  admin_lock: boolean;
  mfa_enabled: boolean;
  mfa_secret_enc: Buffer | null;
  mfa_pending_enc: Buffer | null;
  mfa_last_step: string | null;
}
const mfaUser = (db: Db, userId: string) =>
  one<MfaUser>(
    `SELECT id, name, email, status, must_change_password, mfa_enabled, mfa_secret_enc, mfa_pending_enc, mfa_last_step,
            (locked_until IS NOT NULL AND locked_until > now()) AS locked, lock_reason IS NOT NULL AS admin_lock
     FROM users WHERE id = $1 FOR UPDATE`,
    [userId],
    db,
  );

/* The account a ticket was given for may still sign in. */
function signInRefusal(u: MfaUser | null): Refusal | null {
  if (!u || u.status !== 'ACTIVE') return { error: EXPIRED, status: 401 };
  if (u.locked) return { error: lockedMessage(u.admin_lock), status: 401 };
  return null;
}

async function issuerName(db: Db): Promise<string> {
  const r = await one<{ name: string | null }>(`SELECT settings->>'name' AS name FROM platform_settings WHERE id`, [], db);
  return r?.name || 'Forms Platform';
}

/* A new secret waits until a code of it is confirmed; the app reads it from the QR code (or it is typed in). */
async function beginSetup(db: Db, u: { id: string; email: string }) {
  const secret = newTotpSecret();
  await db.query(`UPDATE users SET mfa_pending_enc = $2 WHERE id = $1`, [u.id, sealSecret(secret)]);
  const issuer = await issuerName(db);
  return { secret: toBase32(secret), otpauthUrl: otpauthUrl(secret, u.email, issuer), issuer, account: u.email };
}

/* A code of the waiting secret turns two-factor authentication on, with new recovery codes; null: the code is wrong. */
async function finishSetup(db: Db, u: MfaUser, code: string): Promise<string[] | null> {
  const secret = openSecret(u.mfa_pending_enc);
  const step = secret ? matchTotp(secret, code, null) : null;
  if (step === null) return null;
  await db.query(
    `UPDATE users SET mfa_secret_enc = mfa_pending_enc, mfa_pending_enc = NULL, mfa_enabled = true, mfa_enabled_at = now(), mfa_last_step = $2 WHERE id = $1`,
    [u.id, step],
  );
  return issueRecoveryCodes(db, u.id);
}

api.post(
  '/manage/auth/mfa/verify',
  {
    auth: 'public',
    limited: true,
    summary: 'Second step of the sign-in: a code of the authenticator app, or a recovery code',
    body: z.object({ ticket: ticketBody, code: codeBody }).strict(),
  },
  async ({ req, body }) => {
    const userId = readMfaTicket(body.ticket, 'verify');
    const result = await withSystem(async (db): Promise<Refusal | Session> => {
      const u = await mfaUser(db, userId);
      const refused = signInRefusal(u);
      if (refused || !u!.mfa_enabled) return refused ?? ({ error: EXPIRED, status: 401 } satisfies Refusal);
      const method = await checkSecondFactor(db, u!, body.code);
      if (!method) {
        await failedAttempt(db, u!.id);
        await audit(db, req, { projectId: null, action: 'staff.mfa_failed', resource: 'user', resourceId: u!.id, actor: staffActor(u!) });
        return { error: 'The code is not correct. Enter the current code of your authenticator app, or one of your recovery codes.', status: 422 } satisfies Refusal;
      }
      const projects = await eligibleProjects(db, u!.id);
      if (!projects.length) return { error: NO_PROJECT, status: 403 } satisfies Refusal;
      if (method === 'RECOVERY_CODE')
        await audit(db, req, { projectId: null, action: 'staff.recovery_code_used', resource: 'user', resourceId: u!.id, actor: staffActor(u!), details: { left: await recoveryCodesLeft(db, u!.id) } });
      return startSession(db, req, u!, method, projects);
    });
    if ('error' in result) throw refuse(result);
    return ok(result, 'Signed in');
  },
);

/* The platform requires two-factor authentication and the account has none yet: set up during the sign-in. */
api.post(
  '/manage/auth/mfa/setup/start',
  { auth: 'public', limited: true, summary: 'Required two-factor setup during the sign-in: the QR code', body: z.object({ ticket: ticketBody }).strict() },
  async ({ body }) => {
    const userId = readMfaTicket(body.ticket, 'setup');
    const result = await withSystem(async (db): Promise<Refusal | Awaited<ReturnType<typeof beginSetup>>> => {
      const u = await mfaUser(db, userId);
      const refused = signInRefusal(u);
      if (refused) return refused;
      if (u!.mfa_enabled) return { error: 'Two-factor authentication is already set up. Please sign in again.', status: 401 } satisfies Refusal;
      return beginSetup(db, u!);
    });
    if ('error' in result) throw refuse(result);
    return ok(result);
  },
);

api.post(
  '/manage/auth/mfa/setup/finish',
  {
    auth: 'public',
    limited: true,
    summary: 'Required two-factor setup during the sign-in: confirm a code, get the recovery codes and the session',
    body: z.object({ ticket: ticketBody, code: codeBody }).strict(),
  },
  async ({ req, body }) => {
    const userId = readMfaTicket(body.ticket, 'setup');
    const result = await withSystem(async (db): Promise<Refusal | (Session & { recoveryCodes: string[] })> => {
      const u = await mfaUser(db, userId);
      const refused = signInRefusal(u);
      if (refused) return refused;
      if (u!.mfa_enabled) return { error: 'Two-factor authentication is already set up. Please sign in again.', status: 401 } satisfies Refusal;
      const recoveryCodes = await finishSetup(db, u!, body.code);
      if (!recoveryCodes) return { error: WRONG_CODE, status: 422 } satisfies Refusal;
      await audit(db, req, { projectId: null, action: 'staff.mfa_enabled', resource: 'user', resourceId: u!.id, actor: staffActor(u!), details: { atSignIn: true } });
      const projects = await eligibleProjects(db, u!.id);
      if (!projects.length) return { error: NO_PROJECT, status: 403 } satisfies Refusal;
      return { ...(await startSession(db, req, u!, 'TOTP', projects)), recoveryCodes };
    });
    if ('error' in result) throw refuse(result);
    return ok(result, 'Two-factor authentication is on');
  },
);

/* The signed-in user's own two-factor authentication. */
api.get('/manage/auth/mfa', { auth: 'staff-identity', summary: 'Own two-factor authentication: on or off, recovery codes left, whether it is required' }, async ({ db, user }) => {
  const u = (await one<{ mfa_enabled: boolean; mfa_enabled_at: Date | null }>(`SELECT mfa_enabled, mfa_enabled_at FROM users WHERE id = $1`, [user.id], db))!;
  return ok({
    enabled: u.mfa_enabled,
    enabledAt: u.mfa_enabled_at,
    recoveryCodesLeft: u.mfa_enabled ? await recoveryCodesLeft(db, user.id) : 0,
    required: await mfaRequiredFor(db, user.id),
  });
});

api.post('/manage/auth/mfa/setup', { auth: 'staff-identity', limited: true, summary: 'Start setting up two-factor authentication: the QR code' }, async ({ db, user }) => {
  const u = (await mfaUser(db, user.id))!;
  if (u.mfa_enabled) throw AppError.conflict('Two-factor authentication is already on.');
  return ok(await beginSetup(db, u));
});

api.post(
  '/manage/auth/mfa/enable',
  { auth: 'staff-identity', limited: true, summary: 'Confirm a code of the new secret: two-factor authentication is on (recovery codes shown once)', body: z.object({ code: codeBody }).strict() },
  async ({ db, user, body, req }) => {
    const u = (await mfaUser(db, user.id))!;
    if (u.mfa_enabled) throw AppError.conflict('Two-factor authentication is already on.');
    if (!u.mfa_pending_enc) throw AppError.badRequest('Start the setup again: scan the new QR code.');
    const recoveryCodes = await finishSetup(db, u, body.code);
    if (!recoveryCodes) throw AppError.validation([{ field: 'body.code', message: WRONG_CODE }], WRONG_CODE);
    await audit(db, req, { projectId: null, action: 'staff.mfa_enabled', resource: 'user', resourceId: user.id, actor: staffActor(user) });
    return ok({ recoveryCodes }, 'Two-factor authentication is on');
  },
);

api.post(
  '/manage/auth/mfa/disable',
  {
    auth: 'staff-identity',
    limited: true,
    summary: 'Turn own two-factor authentication off (password and a code; not when the platform requires it)',
    body: z.object({ password: z.string().min(1).max(200), code: codeBody }).strict(),
  },
  async ({ db, user, body, req }) => {
    if (await mfaRequiredFor(db, user.id))
      throw AppError.forbidden('Two-factor authentication is required for Project Administrators on this platform and cannot be turned off.');
    const u = (await mfaUser(db, user.id))!;
    if (!u.mfa_enabled) throw AppError.conflict('Two-factor authentication is not on.');
    const row = await one<{ password_hash: string | null }>(`SELECT password_hash FROM users WHERE id = $1`, [user.id], db);
    if (!(await passwordMatches(body.password, row?.password_hash))) throw AppError.validation([{ field: 'body.password', message: 'Password is not correct' }]);
    if (!(await checkSecondFactor(db, u, body.code))) throw AppError.validation([{ field: 'body.code', message: WRONG_CODE }]);
    await clearMfa(db, user.id);
    await audit(db, req, { projectId: null, action: 'staff.mfa_disabled', resource: 'user', resourceId: user.id, actor: staffActor(user) });
    return ok(null, 'Two-factor authentication is off');
  },
);

api.post(
  '/manage/auth/mfa/recovery-codes',
  { auth: 'staff-identity', limited: true, summary: 'New recovery codes (the old ones stop working)', body: z.object({ password: z.string().min(1).max(200) }).strict() },
  async ({ db, user, body, req }) => {
    const u = (await mfaUser(db, user.id))!;
    if (!u.mfa_enabled) throw AppError.conflict('Two-factor authentication is not on.');
    const row = await one<{ password_hash: string | null }>(`SELECT password_hash FROM users WHERE id = $1`, [user.id], db);
    if (!(await passwordMatches(body.password, row?.password_hash))) throw AppError.validation([{ field: 'body.password', message: 'Password is not correct' }]);
    const recoveryCodes = await issueRecoveryCodes(db, user.id);
    await audit(db, req, { projectId: null, action: 'staff.recovery_codes_regenerated', resource: 'user', resourceId: user.id, actor: staffActor(user) });
    return ok({ recoveryCodes }, 'New recovery codes');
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

api.post('/manage/auth/logout', { auth: 'staff-identity', summary: 'Sign out' }, async ({ db, user, req }) => {
  await db.query(`UPDATE staff_sessions SET revoked_at = now(), revoke_reason = $2 WHERE id = $1 AND revoked_at IS NULL`, [user.sessionId, SESSION_END.SIGN_OUT]);
  await audit(db, req, { projectId: user.sessionProjectId, action: 'staff.logout', resource: 'user', resourceId: user.id, actor: staffActor(user) });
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
    await endUserSessions(db, user.id, SESSION_END.PASSWORD_CHANGED, user.sessionId);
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
      if (!t || !['ACTIVE', 'INVITED'].includes(t.status)) return false;
      await db.query(`UPDATE user_tokens SET used_at = now() WHERE id = $1`, [t.id]);
      /* A Super Admin's lock stays until it ends or is lifted; a lock of failed sign-ins ends with the new password. */
      await db.query(
        `UPDATE users SET password_hash = $2, must_change_password = false, password_changed_at = now(), failed_logins = 0,
           locked_until = CASE WHEN lock_reason IS NULL THEN NULL ELSE locked_until END,
           status = CASE WHEN status = 'INVITED' THEN 'ACTIVE' ELSE status END WHERE id = $1`,
        [t.user_id, await hashPassword(body.password)],
      );
      await endUserSessions(db, t.user_id, SESSION_END.PASSWORD_RESET);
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
      if (!t || !['ACTIVE', 'INVITED'].includes(t.status)) return false;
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
    `SELECT p.id, p.code, p.name, p.slug, p.description, p.timezone, p.settings, p.default_form_id, p.expires_at, ${limitColumns()}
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
    /* A Project Administrator limited by an admin role of the Super Admin (cannot make others Project Administrators). */
    adminLimited: staff.adminLimited,
    /* What their admin role leaves out: they cannot grant it to others either. */
    adminWithheld: [...staff.adminWithheld],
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
