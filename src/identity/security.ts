import { one, type Db } from '../db/pool';
import { hashRecoveryCode, looksLikeRecoveryCode, matchTotp, newRecoveryCodes, openSecret } from '../lib/totp';

/*
 * The security of staff accounts, shared by the staff sign-in, the Super Admin's Project Admin management and the
 * project's members page: why sessions end, two-factor authentication (TOTP) and its recovery codes, and who counts as a
 * Project Administrator.
 */

/* Why a session ended (staff_sessions.revoke_reason), as the session lists show it. */
export const SESSION_END = {
  SIGN_OUT: 'SIGN_OUT',
  PASSWORD_CHANGED: 'PASSWORD_CHANGED',
  PASSWORD_RESET: 'PASSWORD_RESET',
  ACCOUNT_DEACTIVATED: 'ACCOUNT_DEACTIVATED',
  ACCOUNT_SUSPENDED: 'ACCOUNT_SUSPENDED',
  ACCOUNT_LOCKED: 'ACCOUNT_LOCKED',
  ACCESS_REMOVED: 'ACCESS_REMOVED',
  CREDENTIALS_REVOKED: 'CREDENTIALS_REVOKED',
  MFA_RESET: 'MFA_RESET',
  SUPER_ADMIN: 'SUPER_ADMIN',
  LOGOUT_ALL: 'LOGOUT_ALL',
  PROJECT_ADMIN: 'PROJECT_ADMIN',
} as const;
export type SessionEnd = (typeof SESSION_END)[keyof typeof SESSION_END];

/* The live sessions of a user end now (all of them, or all but one); how many ended. */
export async function endUserSessions(db: Db, userId: string, reason: SessionEnd, exceptSessionId?: string | null): Promise<number> {
  const r = await db.query(
    `UPDATE staff_sessions SET revoked_at = now(), revoke_reason = $3
     WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now() AND id IS DISTINCT FROM $2`,
    [userId, exceptSessionId ?? null, reason],
  );
  return r.rowCount ?? 0;
}

/* The live sessions of a user that are working in one project end now (they keep nothing of it). */
export async function endProjectSessions(db: Db, userId: string, projectId: string, reason: SessionEnd): Promise<number> {
  const r = await db.query(
    `UPDATE staff_sessions SET revoked_at = now(), revoke_reason = $3
     WHERE user_id = $1 AND project_id = $2 AND revoked_at IS NULL AND expires_at > now()`,
    [userId, projectId, reason],
  );
  return r.rowCount ?? 0;
}

/* Unused invitation and reset links stop working. */
export const cancelUserLinks = (db: Db, userId: string) =>
  db.query(`UPDATE user_tokens SET used_at = now() WHERE user_id = $1 AND used_at IS NULL`, [userId]);

/* SQL: the user (by its table alias) holds the Project Administrator role in some project, in any state. */
export const projectAdminSql = (alias: string) => `EXISTS (SELECT 1 FROM project_memberships am JOIN membership_roles amr ON amr.membership_id = am.id
  JOIN roles ar ON ar.id = amr.role_id AND ar.system_key = 'project_admin' WHERE am.user_id = ${alias}.id)`;
export const IS_PROJECT_ADMIN = projectAdminSql('u');

export async function isProjectAdmin(db: Db, userId: string, activeOnly = false): Promise<boolean> {
  return !!(await one(
    `SELECT 1 FROM project_memberships m JOIN membership_roles mr ON mr.membership_id = m.id
     JOIN roles r ON r.id = mr.role_id AND r.system_key = 'project_admin'
     WHERE m.user_id = $1 ${activeOnly ? `AND m.status = 'ACTIVE'` : ''} LIMIT 1`,
    [userId],
    db,
  ));
}

export interface SecuritySettings {
  requireAdminMfa: boolean;
  updatedAt: Date | null;
  updatedBy: string | null;
}

export async function securitySettings(db: Db): Promise<SecuritySettings> {
  const r = await one<{ require_admin_mfa: boolean; updated_at: Date; updated_by_name: string | null }>(
    `SELECT s.require_admin_mfa, s.updated_at, a.name AS updated_by_name FROM security_settings s LEFT JOIN platform_admins a ON a.id = s.updated_by WHERE s.id`,
    [],
    db,
  );
  return { requireAdminMfa: r?.require_admin_mfa ?? false, updatedAt: r?.updated_at ?? null, updatedBy: r?.updated_by_name ?? null };
}

/* Whether this user must sign in with two-factor authentication: the platform requires it of every active Project Administrator. */
export async function mfaRequiredFor(db: Db, userId: string): Promise<boolean> {
  return (await securitySettings(db)).requireAdminMfa && (await isProjectAdmin(db, userId, true));
}

/* New recovery codes replace the old ones; the codes themselves are shown once and never stored. */
export async function issueRecoveryCodes(db: Db, userId: string): Promise<string[]> {
  const codes = newRecoveryCodes();
  await db.query(`DELETE FROM user_recovery_codes WHERE user_id = $1`, [userId]);
  for (const c of codes) await db.query(`INSERT INTO user_recovery_codes (user_id, code_hash) VALUES ($1, $2)`, [userId, hashRecoveryCode(userId, c)]);
  return codes;
}

export async function recoveryCodesLeft(db: Db, userId: string): Promise<number> {
  return (await one<{ n: number }>(`SELECT count(*)::int AS n FROM user_recovery_codes WHERE user_id = $1 AND used_at IS NULL`, [userId], db))!.n;
}

/* Two-factor authentication is off: secret, pending secret and recovery codes are deleted. */
export async function clearMfa(db: Db, userId: string): Promise<void> {
  await db.query(
    `UPDATE users SET mfa_enabled = false, mfa_secret_enc = NULL, mfa_pending_enc = NULL, mfa_enabled_at = NULL, mfa_last_step = NULL WHERE id = $1`,
    [userId],
  );
  await db.query(`DELETE FROM user_recovery_codes WHERE user_id = $1`, [userId]);
}

/*
 * The second factor of an account with two-factor authentication: a code of the app (once per step), or an unused
 * recovery code (used up). null: not accepted. The caller holds the user's row lock.
 */
export async function checkSecondFactor(
  db: Db,
  user: { id: string; mfa_secret_enc: Buffer | null; mfa_last_step: string | number | null },
  code: string,
): Promise<'TOTP' | 'RECOVERY_CODE' | null> {
  const given = code.trim();
  if (/^\d{3}\s?\d{3}$/.test(given)) {
    const secret = openSecret(user.mfa_secret_enc);
    if (!secret) return null;
    const step = matchTotp(secret, given, user.mfa_last_step === null ? null : Number(user.mfa_last_step));
    if (step === null) return null;
    await db.query(`UPDATE users SET mfa_last_step = $2 WHERE id = $1`, [user.id, step]);
    return 'TOTP';
  }
  if (!looksLikeRecoveryCode(given)) return null;
  const used = await one(
    `UPDATE user_recovery_codes SET used_at = now() WHERE user_id = $1 AND code_hash = $2 AND used_at IS NULL RETURNING id`,
    [user.id, hashRecoveryCode(user.id, given)],
    db,
  );
  return used ? 'RECOVERY_CODE' : null;
}
