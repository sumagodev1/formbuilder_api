-- Project Admin management by the Super Admin: admin roles (what a Project Administrator may do in their projects),
-- account states set by a Super Admin (suspended, locked), two-factor authentication (TOTP) of staff accounts with
-- recovery codes, why a session ended, and the platform's security settings.

-- Admin roles, chosen by the Super Admin from the workspace permission catalogue. A Project Administrator with an admin
-- role may do only what it allows, in every project where they are a Project Administrator (their other roles there
-- included). Without one (users.admin_role_id NULL) they have Full access, as before admin roles existed.
CREATE TABLE admin_roles (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        varchar(80) NOT NULL,
  description varchar(500),
  created_by  uuid REFERENCES platform_admins (id) ON DELETE SET NULL,
  updated_by  uuid REFERENCES platform_admins (id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_admin_roles_name ON admin_roles (lower(name));
CREATE TRIGGER admin_roles_updated_at BEFORE UPDATE ON admin_roles FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE admin_role_permissions (
  role_id         uuid NOT NULL REFERENCES admin_roles (id) ON DELETE CASCADE,
  permission_key  varchar(60) NOT NULL REFERENCES permissions (key) ON DELETE CASCADE,
  PRIMARY KEY (role_id, permission_key)
);

ALTER TABLE users
  -- An assigned admin role cannot be deleted.
  ADD COLUMN admin_role_id   uuid REFERENCES admin_roles (id) ON DELETE RESTRICT,
  -- Why a Super Admin suspended or deactivated the account, or locked it (NULL: locked by failed sign-ins).
  ADD COLUMN status_reason   varchar(300),
  ADD COLUMN lock_reason     varchar(300),
  -- Two-factor authentication (TOTP): the secret AES-256-GCM encrypted (iv | tag | ciphertext). A new secret waits in
  -- mfa_pending_enc until a code made from it is confirmed.
  ADD COLUMN mfa_secret_enc  bytea,
  ADD COLUMN mfa_pending_enc bytea,
  ADD COLUMN mfa_enabled     boolean NOT NULL DEFAULT false,
  ADD COLUMN mfa_enabled_at  timestamptz,
  -- The time step of the last code accepted: a code is never accepted twice.
  ADD COLUMN mfa_last_step   bigint,
  ADD CONSTRAINT users_mfa_secret CHECK (NOT mfa_enabled OR mfa_secret_enc IS NOT NULL);
CREATE INDEX ix_users_admin_role ON users (admin_role_id) WHERE admin_role_id IS NOT NULL;

-- SUSPENDED: set by a Super Admin, like INACTIVE it ends every session and refuses sign-in. An invitation that was
-- deactivated keeps no password, so only an active account must have one.
ALTER TABLE users DROP CONSTRAINT users_status_check;
ALTER TABLE users ADD CONSTRAINT users_status_check CHECK (status IN ('INVITED', 'ACTIVE', 'INACTIVE', 'SUSPENDED'));
ALTER TABLE users DROP CONSTRAINT users_check;
ALTER TABLE users ADD CONSTRAINT users_password_check CHECK (status <> 'ACTIVE' OR password_hash IS NOT NULL);

-- Single-use recovery codes of two-factor authentication: only an HMAC is stored.
CREATE TABLE user_recovery_codes (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  code_hash   char(64) NOT NULL,
  used_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_user_recovery_codes_user ON user_recovery_codes (user_id);

ALTER TABLE staff_sessions
  -- Why the session ended: SIGN_OUT, PASSWORD_CHANGED, PASSWORD_RESET, ACCOUNT_DEACTIVATED, SUPER_ADMIN, LOGOUT_ALL, …
  ADD COLUMN revoke_reason varchar(30),
  -- How the sign-in was confirmed: PASSWORD, TOTP or RECOVERY_CODE.
  ADD COLUMN auth_method   varchar(15) NOT NULL DEFAULT 'PASSWORD';
CREATE INDEX ix_staff_sessions_live ON staff_sessions (user_id) WHERE revoked_at IS NULL;

-- The platform's security settings (one row; none = the defaults).
CREATE TABLE security_settings (
  id                 boolean PRIMARY KEY DEFAULT true CHECK (id),
  -- Every Project Administrator must sign in with two-factor authentication (set up at the next sign-in).
  require_admin_mfa  boolean NOT NULL DEFAULT false,
  updated_by         uuid REFERENCES platform_admins (id) ON DELETE SET NULL,
  updated_at         timestamptz NOT NULL DEFAULT now()
);

-- The security log reads the newest records of some actions across every project.
CREATE INDEX ix_audit_logs_action ON audit_logs (action, created_at DESC);
