-- Two-factor authentication (TOTP) of Super Admins is removed: Super Admins sign in with e-mail and password only.

-- A session that was still waiting for its code never becomes a full session: it is ended (the admin signs in again).
UPDATE platform_sessions SET revoked_at = now() WHERE mfa_pending AND revoked_at IS NULL;
ALTER TABLE platform_sessions DROP COLUMN mfa_pending;

-- The encrypted TOTP secrets are deleted with their columns (the CHECK between them goes with them).
ALTER TABLE platform_admins
  DROP COLUMN mfa_secret_enc,
  DROP COLUMN mfa_enabled;
