-- Forms platform: multi-tenant SaaS form builder and application management. A project is a tenant.
--
-- Conventions
--  * uuid keys, timestamptz everywhere (UTC), explicit status columns, soft delete (deleted_at) only where a trash exists.
--  * Every tenant-owned table has project_id and UNIQUE (project_id, id); references between tenant tables are composite
--    (project_id, x_id) → (project_id, id), so a row can never point at a row of another project.
--  * Row-Level Security (FORCED, so it applies to the table owner too) on every tenant table: a row is visible only when
--    app.project_id is the row's project, or when app.rls_bypass is on (platform / system code paths). The application
--    sets both per transaction (set_config(…, true)); outside of one, tenant tables look empty. Foreign key checks are not
--    subject to RLS.
--  * Append-only tables (audit_logs, application_history) refuse UPDATE and DELETE.

-- ------------------------------------------------------------------------------------------------------------- helpers

CREATE FUNCTION app_project() RETURNS uuid LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT CASE WHEN coalesce(current_setting('app.project_id', true), '') ~* '^[0-9a-f-]{36}$'
              THEN current_setting('app.project_id', true)::uuid END
$$;

CREATE FUNCTION app_bypass() RETURNS boolean LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT coalesce(current_setting('app.rls_bypass', true), '') = 'on'
$$;

CREATE FUNCTION set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $$;

CREATE FUNCTION refuse_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END $$;

-- ------------------------------------------------------------------------------------------------- platform identities

-- Platform Super Admins: a realm of their own (/super-admin), never a project membership.
CREATE TABLE platform_admins (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email           varchar(254) NOT NULL CHECK (email = lower(email)),
  name            varchar(150) NOT NULL,
  password_hash   varchar(255) NOT NULL,
  status          varchar(10) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'INACTIVE')),
  -- TOTP secret, AES-256-GCM encrypted (iv | tag | ciphertext); MFA is required at login once enabled.
  mfa_secret_enc  bytea,
  mfa_enabled     boolean NOT NULL DEFAULT false,
  failed_logins   integer NOT NULL DEFAULT 0,
  locked_until    timestamptz,
  last_login_at   timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (NOT mfa_enabled OR mfa_secret_enc IS NOT NULL)
);
CREATE UNIQUE INDEX uq_platform_admins_email ON platform_admins (email);

CREATE TABLE platform_sessions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id     uuid NOT NULL REFERENCES platform_admins (id) ON DELETE CASCADE,
  -- A session waiting for its TOTP code cannot call anything else.
  mfa_pending  boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz,
  ip           varchar(64),
  user_agent   varchar(300)
);
CREATE INDEX ix_platform_sessions_admin ON platform_sessions (admin_id);

-- One global identity per normalised e-mail address for every project administrator and staff member.
CREATE TABLE users (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email                varchar(254) NOT NULL CHECK (email = lower(email)),
  name                 varchar(150) NOT NULL,
  -- NULL until an invitation is accepted.
  password_hash        varchar(255),
  status               varchar(10) NOT NULL DEFAULT 'INVITED' CHECK (status IN ('INVITED', 'ACTIVE', 'INACTIVE')),
  must_change_password boolean NOT NULL DEFAULT false,
  failed_logins        integer NOT NULL DEFAULT 0,
  locked_until         timestamptz,
  password_changed_at  timestamptz,
  last_login_at        timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  CHECK (status = 'INVITED' OR password_hash IS NOT NULL)
);
CREATE UNIQUE INDEX uq_users_email ON users (email);

-- Invitation and password-reset tokens: only an HMAC is stored; single use, short-lived.
CREATE TABLE user_tokens (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind        varchar(10) NOT NULL CHECK (kind IN ('INVITE', 'RESET')),
  token_hash  char(64) NOT NULL UNIQUE,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_user_tokens_user ON user_tokens (user_id, kind);

-- --------------------------------------------------------------------------------------------------------------- tenants

CREATE TABLE projects (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code               varchar(20) NOT NULL CHECK (code ~ '^[A-Z][A-Z0-9-]{1,19}$'),
  name               varchar(150) NOT NULL,
  -- The current public path (/slug); old ones may stay as aliases in project_slugs.
  slug               varchar(60) NOT NULL CHECK (slug ~ '^[a-z0-9]([a-z0-9-]{0,58}[a-z0-9])?$'),
  description        varchar(2000),
  status             varchar(10) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'INACTIVE', 'ARCHIVED')),
  timezone           varchar(60) NOT NULL DEFAULT 'Asia/Kolkata',
  max_submissions    integer CHECK (max_submissions > 0),
  max_users          integer CHECK (max_users > 0),
  max_storage_mb     integer CHECK (max_storage_mb > 0),
  subscription_plan  varchar(60),
  expires_at         timestamptz,
  default_form_id    uuid,
  -- Branding, application statuses and other project settings (validated by the API).
  settings           jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(settings) = 'object'),
  storage_bytes      bigint NOT NULL DEFAULT 0,
  created_by         uuid REFERENCES platform_admins (id) ON DELETE SET NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_projects_code ON projects (code);
CREATE UNIQUE INDEX uq_projects_slug ON projects (slug);

-- Every public path a project has ever had: the primary one and aliases. The primary key makes a path belong to one
-- project for ever: an alias is never reassigned to another project.
CREATE TABLE project_slugs (
  slug        varchar(60) PRIMARY KEY CHECK (slug ~ '^[a-z0-9]([a-z0-9-]{0,58}[a-z0-9])?$'),
  project_id  uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  is_primary  boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_project_slugs_primary ON project_slugs (project_id) WHERE is_primary;

CREATE TABLE project_memberships (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id  uuid NOT NULL REFERENCES projects (id) ON DELETE RESTRICT,
  user_id     uuid NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  status      varchar(10) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'INACTIVE')),
  invited_by  uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, user_id),
  UNIQUE (project_id, id)
);
CREATE INDEX ix_memberships_user ON project_memberships (user_id);

-- Staff sessions: the active project is part of the session, checked on every request; revoking the row ends it.
CREATE TABLE staff_sessions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  project_id   uuid REFERENCES projects (id) ON DELETE CASCADE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz,
  ip           varchar(64),
  user_agent   varchar(300)
);
CREATE INDEX ix_staff_sessions_user ON staff_sessions (user_id);

-- ------------------------------------------------------------------------------------------------------------------ RBAC

-- The catalogue of implemented actions (seeded from the code; administrators choose from it, never invent actions).
CREATE TABLE permissions (
  key          varchar(60) PRIMARY KEY CHECK (key ~ '^[a-z_]+\.[a-z_]+$'),
  module       varchar(40) NOT NULL,
  action       varchar(40) NOT NULL,
  description  varchar(300) NOT NULL,
  sort_order   integer NOT NULL DEFAULT 0
);

CREATE TABLE roles (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id    uuid NOT NULL REFERENCES projects (id) ON DELETE RESTRICT,
  name          varchar(80) NOT NULL,
  description   varchar(500),
  -- The Project Administrator role of each project: every permission, cannot be changed or deleted.
  system_key    varchar(30) CHECK (system_key IN ('project_admin')),
  -- { "<formId>": { "<fieldKey>": "none" | "masked" | "view" | "edit" } }: narrower than the role's permissions.
  field_access  jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(field_access) = 'object'),
  -- ALL = every application; ASSIGNED = only applications assigned to the member.
  record_scope  varchar(10) NOT NULL DEFAULT 'ALL' CHECK (record_scope IN ('ALL', 'ASSIGNED')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, id)
);
CREATE UNIQUE INDEX uq_roles_name ON roles (project_id, lower(name));
CREATE UNIQUE INDEX uq_roles_system ON roles (project_id, system_key) WHERE system_key IS NOT NULL;

CREATE TABLE role_permissions (
  project_id      uuid NOT NULL,
  role_id         uuid NOT NULL,
  permission_key  varchar(60) NOT NULL REFERENCES permissions (key) ON DELETE CASCADE,
  PRIMARY KEY (role_id, permission_key),
  FOREIGN KEY (project_id, role_id) REFERENCES roles (project_id, id) ON DELETE CASCADE
);

-- The roles of a membership (one or many); a role assigned to anyone cannot be deleted (RESTRICT).
CREATE TABLE membership_roles (
  project_id     uuid NOT NULL,
  membership_id  uuid NOT NULL,
  role_id        uuid NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (membership_id, role_id),
  FOREIGN KEY (project_id, membership_id) REFERENCES project_memberships (project_id, id) ON DELETE CASCADE,
  FOREIGN KEY (project_id, role_id) REFERENCES roles (project_id, id) ON DELETE RESTRICT
);
CREATE INDEX ix_membership_roles_role ON membership_roles (role_id);

-- ----------------------------------------------------------------------------------------------------------- master data

CREATE TABLE master_lists (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id      uuid NOT NULL REFERENCES projects (id) ON DELETE RESTRICT,
  name            varchar(120) NOT NULL,
  description     varchar(500),
  -- Items of this list may have a parent item in the parent list (e.g. District → State).
  parent_list_id  uuid,
  is_active       boolean NOT NULL DEFAULT true,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, id),
  FOREIGN KEY (project_id, parent_list_id) REFERENCES master_lists (project_id, id) ON DELETE RESTRICT,
  CHECK (parent_list_id IS DISTINCT FROM id)
);
CREATE UNIQUE INDEX uq_master_lists_name ON master_lists (project_id, lower(name));

CREATE TABLE master_items (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id      uuid NOT NULL,
  list_id         uuid NOT NULL,
  parent_item_id  uuid,
  -- The stored value of an answer: stable, never renamed.
  code            varchar(80) NOT NULL CHECK (code ~ '^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$'),
  label           varchar(200) NOT NULL,
  sort_order      integer NOT NULL DEFAULT 0 CHECK (sort_order BETWEEN 0 AND 100000),
  is_active       boolean NOT NULL DEFAULT true,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, id),
  FOREIGN KEY (project_id, list_id) REFERENCES master_lists (project_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (project_id, parent_item_id) REFERENCES master_items (project_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX uq_master_items_code ON master_items (list_id, lower(code));
CREATE INDEX ix_master_items_list ON master_items (list_id, sort_order, label);
CREATE INDEX ix_master_items_parent ON master_items (parent_item_id);

-- ------------------------------------------------------------------------------------------------------------------ forms

CREATE TABLE forms (
  id                         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id                 uuid NOT NULL REFERENCES projects (id) ON DELETE RESTRICT,
  name                       varchar(150) NOT NULL,
  slug                       varchar(60) NOT NULL CHECK (slug ~ '^[a-z0-9]([a-z0-9-]{0,58}[a-z0-9])?$'),
  description                varchar(2000),
  -- Manual state; the public lifecycle (coming soon / open / closed) is derived with the schedule and the cap.
  state                      varchar(10) NOT NULL DEFAULT 'DRAFT' CHECK (state IN ('DRAFT', 'PUBLISHED', 'PAUSED', 'CLOSED', 'ARCHIVED')),
  auth_mode                  varchar(12) NOT NULL DEFAULT 'ANONYMOUS' CHECK (auth_mode IN ('ANONYMOUS', 'ACCOUNT', 'OTP_EMAIL', 'OTP_MOBILE')),
  opens_at                   timestamptz,
  closes_at                  timestamptz,
  timezone                   varchar(60) NOT NULL DEFAULT 'Asia/Kolkata',
  -- target = a goal for the dashboard; hard_cap = no final submission beyond it.
  target_count               integer CHECK (target_count >= 0),
  hard_cap                   integer CHECK (hard_cap > 0),
  submitted_count            integer NOT NULL DEFAULT 0 CHECK (submitted_count >= 0),
  -- Minutes after closes_at in which a draft started before the close may still be submitted.
  grace_minutes              integer NOT NULL DEFAULT 0 CHECK (grace_minutes BETWEEN 0 AND 1440),
  allow_draft_view_after_close boolean NOT NULL DEFAULT true,
  allow_edit_after_submit    boolean NOT NULL DEFAULT false,
  allow_multiple             boolean NOT NULL DEFAULT false,
  application_prefix         varchar(12) NOT NULL DEFAULT 'APP' CHECK (application_prefix ~ '^[A-Z0-9][A-Z0-9-]{0,11}$'),
  next_application_seq       integer NOT NULL DEFAULT 1,
  -- Coming soon / closed / paused messages, success message, terms…
  messages                   jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(messages) = 'object'),
  -- Overrides of the project's branding for this form.
  branding                   jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(branding) = 'object'),
  published_version_id       uuid,
  open_notified_at           timestamptz,
  close_notified_at          timestamptz,
  created_by                 uuid REFERENCES users (id) ON DELETE SET NULL,
  updated_by                 uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at                 timestamptz NOT NULL DEFAULT now(),
  updated_at                 timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, id),
  CHECK (closes_at IS NULL OR opens_at IS NULL OR closes_at > opens_at)
);
CREATE UNIQUE INDEX uq_forms_slug ON forms (project_id, slug);
CREATE INDEX ix_forms_project ON forms (project_id, state);

ALTER TABLE projects ADD CONSTRAINT fk_projects_default_form
  FOREIGN KEY (id, default_form_id) REFERENCES forms (project_id, id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED;

-- Every path a form has had within its project (primary + aliases); never reassigned to another form.
CREATE TABLE form_slugs (
  project_id  uuid NOT NULL,
  slug        varchar(60) NOT NULL CHECK (slug ~ '^[a-z0-9]([a-z0-9-]{0,58}[a-z0-9])?$'),
  form_id     uuid NOT NULL,
  is_primary  boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, slug),
  FOREIGN KEY (project_id, form_id) REFERENCES forms (project_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX uq_form_slugs_primary ON form_slugs (form_id) WHERE is_primary;

-- A version of a form: the schema (pages → sections → fields → options/rules) as one canonical document. A DRAFT is
-- edited (revision counts the saves); PUBLISHED and SUPERSEDED versions are immutable snapshots.
CREATE TABLE form_versions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id    uuid NOT NULL,
  form_id       uuid NOT NULL,
  version_no    integer NOT NULL CHECK (version_no > 0),
  status        varchar(10) NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'PUBLISHED', 'SUPERSEDED')),
  schema        jsonb NOT NULL CHECK (jsonb_typeof(schema) = 'object'),
  revision      integer NOT NULL DEFAULT 1,
  notes         varchar(500),
  created_by    uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  published_at  timestamptz,
  published_by  uuid REFERENCES users (id) ON DELETE SET NULL,
  UNIQUE (project_id, id),
  UNIQUE (form_id, version_no),
  FOREIGN KEY (project_id, form_id) REFERENCES forms (project_id, id) ON DELETE RESTRICT,
  CHECK (status = 'DRAFT' OR published_at IS NOT NULL)
);
CREATE UNIQUE INDEX uq_form_versions_draft ON form_versions (form_id) WHERE status = 'DRAFT';
CREATE UNIQUE INDEX uq_form_versions_published ON form_versions (form_id) WHERE status = 'PUBLISHED';

CREATE FUNCTION form_version_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'DRAFT' THEN RAISE EXCEPTION 'a published form version cannot be deleted'; END IF;
    RETURN OLD;
  END IF;
  IF OLD.status <> 'DRAFT' AND (NEW.schema IS DISTINCT FROM OLD.schema OR NEW.version_no <> OLD.version_no
                                OR NEW.form_id <> OLD.form_id OR NEW.status = 'DRAFT') THEN
    RAISE EXCEPTION 'a published form version is immutable';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER form_versions_immutable BEFORE UPDATE OR DELETE ON form_versions FOR EACH ROW EXECUTE FUNCTION form_version_immutable();

ALTER TABLE forms ADD CONSTRAINT fk_forms_published_version
  FOREIGN KEY (project_id, published_version_id) REFERENCES form_versions (project_id, id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED;

-- One row per field of each version (materialised from the schema): the index the dashboard, filters, exports and
-- dependency checks use, with the label the field had in that version.
CREATE TABLE form_fields (
  project_id   uuid NOT NULL,
  form_id      uuid NOT NULL,
  version_id   uuid NOT NULL,
  version_no   integer NOT NULL,
  key          varchar(60) NOT NULL,
  type         varchar(20) NOT NULL,
  label        varchar(300) NOT NULL,
  page_id      varchar(40) NOT NULL,
  position     integer NOT NULL,
  is_active    boolean NOT NULL,
  is_sensitive boolean NOT NULL DEFAULT false,
  is_listable  boolean NOT NULL DEFAULT true,
  options      jsonb,
  master_list_id uuid,
  PRIMARY KEY (version_id, key),
  FOREIGN KEY (project_id, version_id) REFERENCES form_versions (project_id, id) ON DELETE CASCADE
);
CREATE INDEX ix_form_fields_form ON form_fields (form_id, key, version_no DESC);
CREATE INDEX ix_form_fields_master ON form_fields (master_list_id) WHERE master_list_id IS NOT NULL;

-- ------------------------------------------------------------------------------------------------- candidates & answers

-- Candidates of a project (ACCOUNT and OTP forms). Separate from staff identities; never a staff login.
CREATE TABLE candidates (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id        uuid NOT NULL REFERENCES projects (id) ON DELETE RESTRICT,
  name              varchar(150),
  email             varchar(254) CHECK (email = lower(email)),
  mobile            varchar(20),
  password_hash     varchar(255),
  email_verified_at timestamptz,
  status            varchar(10) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'INACTIVE')),
  -- The form through which the candidate registered (for "registered but not started").
  source_form_id    uuid,
  otp_hash          char(64),
  otp_expires_at    timestamptz,
  otp_sent_at       timestamptz,
  otp_attempts      integer NOT NULL DEFAULT 0,
  failed_logins     integer NOT NULL DEFAULT 0,
  locked_until      timestamptz,
  session_version   integer NOT NULL DEFAULT 1,
  -- The candidate declined reminder e-mails (transactional e-mails such as the receipt still go out).
  reminders_opt_out boolean NOT NULL DEFAULT false,
  last_login_at     timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, id),
  FOREIGN KEY (project_id, source_form_id) REFERENCES forms (project_id, id) ON DELETE SET NULL (source_form_id),
  CHECK (email IS NOT NULL OR mobile IS NOT NULL)
);
CREATE UNIQUE INDEX uq_candidates_email ON candidates (project_id, email) WHERE email IS NOT NULL;
CREATE UNIQUE INDEX uq_candidates_mobile ON candidates (project_id, mobile) WHERE mobile IS NOT NULL;
CREATE INDEX ix_candidates_source ON candidates (source_form_id);

-- An application: a draft bound to the form version it was started on, submitted once.
CREATE TABLE applications (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id          uuid NOT NULL,
  form_id             uuid NOT NULL,
  version_id          uuid NOT NULL,
  candidate_id        uuid,
  application_number  varchar(30),
  status              varchar(10) NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'SUBMITTED')),
  -- Project-configured review status (e.g. Under review, Shortlisted); NULL = new.
  review_status       varchar(40),
  answers             jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(answers) = 'object'),
  answered_count      integer NOT NULL DEFAULT 0,
  progress            jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(progress) = 'object'),
  progress_percent    smallint NOT NULL DEFAULT 0 CHECK (progress_percent BETWEEN 0 AND 100),
  current_page_id     varchar(40),
  -- Increases with every save: a save based on an older revision is refused (out-of-order or concurrent writes).
  revision            integer NOT NULL DEFAULT 1,
  -- Anonymous forms: the HMAC of a high-entropy resume token.
  resume_token_hash   char(64),
  resume_expires_at   timestamptz,
  submitted_at        timestamptz,
  submit_key          varchar(80),
  last_activity_at    timestamptz NOT NULL DEFAULT now(),
  reminder_sent_at    timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  deleted_at          timestamptz,
  deleted_by          uuid REFERENCES users (id) ON DELETE SET NULL,
  UNIQUE (project_id, id),
  FOREIGN KEY (project_id, form_id) REFERENCES forms (project_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (project_id, version_id) REFERENCES form_versions (project_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (project_id, candidate_id) REFERENCES candidates (project_id, id) ON DELETE RESTRICT,
  CHECK (status = 'DRAFT' OR (submitted_at IS NOT NULL AND application_number IS NOT NULL))
);
CREATE UNIQUE INDEX uq_applications_number ON applications (project_id, application_number) WHERE application_number IS NOT NULL;
CREATE UNIQUE INDEX uq_applications_resume ON applications (resume_token_hash) WHERE resume_token_hash IS NOT NULL;
CREATE INDEX ix_applications_list ON applications (project_id, form_id, status, updated_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX ix_applications_candidate ON applications (candidate_id, form_id);
CREATE INDEX ix_applications_answers ON applications USING gin (answers jsonb_path_ops);

CREATE TABLE application_documents (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id      uuid NOT NULL,
  application_id  uuid NOT NULL,
  field_key       varchar(60) NOT NULL,
  storage_key     varchar(500) NOT NULL UNIQUE,
  original_name   varchar(255) NOT NULL,
  mime_type       varchar(100) NOT NULL,
  size_bytes      integer NOT NULL CHECK (size_bytes > 0),
  sha256          char(64) NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, id),
  FOREIGN KEY (project_id, application_id) REFERENCES applications (project_id, id) ON DELETE CASCADE
);
CREATE INDEX ix_application_documents_app ON application_documents (application_id);

-- Changes of an application after submission (staff edits, status changes): who, when, what. Append-only.
CREATE TABLE application_history (
  seq             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id      uuid NOT NULL,
  application_id  uuid NOT NULL,
  kind            varchar(20) NOT NULL CHECK (kind IN ('SUBMITTED', 'EDITED', 'STATUS', 'DELETED', 'RESTORED', 'ASSIGNED')),
  changes         jsonb NOT NULL DEFAULT '[]',
  actor_kind      varchar(10) NOT NULL CHECK (actor_kind IN ('STAFF', 'CANDIDATE', 'SYSTEM')),
  actor_id        uuid,
  actor_label     varchar(300),
  created_at      timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (project_id, application_id) REFERENCES applications (project_id, id) ON DELETE CASCADE
);
CREATE INDEX ix_application_history_app ON application_history (application_id, seq DESC);
-- Append-only, except for the cascade of a permanent deletion of its application.
CREATE FUNCTION application_history_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN RAISE EXCEPTION 'application_history is append-only'; END IF;
  IF EXISTS (SELECT 1 FROM applications WHERE id = OLD.application_id) THEN
    RAISE EXCEPTION 'application_history is append-only';
  END IF;
  RETURN OLD;
END $$;
CREATE TRIGGER application_history_append_only BEFORE UPDATE OR DELETE ON application_history
  FOR EACH ROW EXECUTE FUNCTION application_history_guard();

-- Applications assigned to members (for roles whose record scope is ASSIGNED).
CREATE TABLE application_assignments (
  project_id      uuid NOT NULL,
  application_id  uuid NOT NULL,
  membership_id   uuid NOT NULL,
  assigned_by     uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (application_id, membership_id),
  FOREIGN KEY (project_id, application_id) REFERENCES applications (project_id, id) ON DELETE CASCADE,
  FOREIGN KEY (project_id, membership_id) REFERENCES project_memberships (project_id, id) ON DELETE CASCADE
);
CREATE INDEX ix_application_assignments_member ON application_assignments (membership_id);

-- --------------------------------------------------------------------------------------------- dashboard & operations

-- Listing / dashboard configuration of a form: the project default (user_id NULL) and a member's own preferences.
CREATE TABLE dashboard_configurations (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id  uuid NOT NULL,
  form_id     uuid NOT NULL,
  user_id     uuid REFERENCES users (id) ON DELETE CASCADE,
  config      jsonb NOT NULL CHECK (jsonb_typeof(config) = 'object'),
  updated_by  uuid REFERENCES users (id) ON DELETE SET NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, id),
  FOREIGN KEY (project_id, form_id) REFERENCES forms (project_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX uq_dashboard_config ON dashboard_configurations (form_id, coalesce(user_id, '00000000-0000-0000-0000-000000000000'::uuid));

-- Branding images (public by nature): logo, favicon, banner.
CREATE TABLE project_assets (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id   uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  kind         varchar(10) NOT NULL CHECK (kind IN ('LOGO', 'FAVICON', 'BANNER')),
  storage_key  varchar(500) NOT NULL UNIQUE,
  mime_type    varchar(100) NOT NULL,
  size_bytes   integer NOT NULL CHECK (size_bytes > 0),
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, id)
);

CREATE TABLE notification_templates (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id  uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  -- NULL = every form of the project.
  form_id     uuid,
  event       varchar(30) NOT NULL CHECK (event IN ('WELCOME', 'DRAFT_REMINDER', 'SUBMITTED', 'FORM_OPENING', 'FORM_CLOSING', 'STATUS_CHANGED')),
  name        varchar(120) NOT NULL,
  subject     varchar(300) NOT NULL,
  body        varchar(10000) NOT NULL,
  enabled     boolean NOT NULL DEFAULT true,
  -- { "candidate": bool, "emails": [..], "roleIds": [..] }
  recipients  jsonb NOT NULL DEFAULT '{"candidate": true}' CHECK (jsonb_typeof(recipients) = 'object'),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, id),
  FOREIGN KEY (project_id, form_id) REFERENCES forms (project_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX uq_notification_templates ON notification_templates (project_id, event, coalesce(form_id, '00000000-0000-0000-0000-000000000000'::uuid));

-- The outbox and delivery log. dedupe_key makes every event go out once per recipient.
CREATE TABLE notification_logs (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id       uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  template_id      uuid,
  event            varchar(30) NOT NULL,
  dedupe_key       varchar(200) NOT NULL,
  recipient        varchar(254) NOT NULL,
  subject          varchar(300) NOT NULL,
  body_html        text NOT NULL,
  body_text        text NOT NULL,
  status           varchar(10) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'SENT', 'FAILED', 'SKIPPED')),
  attempts         integer NOT NULL DEFAULT 0,
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  last_error       varchar(500),
  created_at       timestamptz NOT NULL DEFAULT now(),
  sent_at          timestamptz,
  UNIQUE (project_id, id),
  UNIQUE (project_id, dedupe_key, recipient),
  FOREIGN KEY (project_id, template_id) REFERENCES notification_templates (project_id, id) ON DELETE SET NULL (template_id)
);
CREATE INDEX ix_notification_logs_due ON notification_logs (next_attempt_at) WHERE status = 'PENDING';

CREATE TABLE export_jobs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id    uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  form_id       uuid NOT NULL,
  requested_by  uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  format        varchar(5) NOT NULL CHECK (format IN ('CSV', 'XLSX')),
  params        jsonb NOT NULL,
  status        varchar(10) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'RUNNING', 'DONE', 'FAILED')),
  row_count     integer,
  storage_key   varchar(500),
  error         varchar(500),
  created_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz,
  expires_at    timestamptz NOT NULL,
  UNIQUE (project_id, id),
  FOREIGN KEY (project_id, form_id) REFERENCES forms (project_id, id) ON DELETE CASCADE
);
CREATE INDEX ix_export_jobs_status ON export_jobs (status, created_at);

-- Who did what. Identity snapshots (actor_label) keep the record readable after a user is removed. Never passwords,
-- tokens, codes or answers. Append-only.
CREATE TABLE audit_logs (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id   uuid REFERENCES projects (id) ON DELETE SET NULL,
  actor_kind   varchar(10) NOT NULL CHECK (actor_kind IN ('PLATFORM', 'STAFF', 'CANDIDATE', 'SYSTEM')),
  actor_id     uuid,
  actor_label  varchar(300),
  action       varchar(80) NOT NULL,
  resource     varchar(60) NOT NULL,
  resource_id  varchar(120),
  details      jsonb,
  ip           varchar(64),
  user_agent   varchar(300),
  request_id   varchar(64),
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_audit_logs_project ON audit_logs (project_id, created_at DESC);
CREATE INDEX ix_audit_logs_resource ON audit_logs (resource, resource_id);
-- Append-only; the ON DELETE SET NULL of a deleted (empty) project is the one change allowed.
CREATE FUNCTION audit_logs_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.project_id IS NOT NULL AND NEW.project_id IS NULL
     AND NEW.action = OLD.action AND NEW.resource = OLD.resource AND NEW.created_at = OLD.created_at
     AND NOT EXISTS (SELECT 1 FROM projects WHERE id = OLD.project_id) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'audit_logs is append-only';
END $$;
CREATE TRIGGER audit_logs_append_only BEFORE UPDATE OR DELETE ON audit_logs FOR EACH ROW EXECUTE FUNCTION audit_logs_guard();

-- ------------------------------------------------------------------------------------------------------- updated_at

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['platform_admins', 'users', 'projects', 'project_memberships', 'roles', 'master_lists',
                           'master_items', 'forms', 'form_versions', 'candidates', 'applications',
                           'notification_templates']
  LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION set_updated_at()', t || '_updated_at', t);
  END LOOP;
END $$;

-- ------------------------------------------------------------------------------------------------ row-level security

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['project_slugs', 'project_memberships', 'roles', 'role_permissions', 'membership_roles',
                           'master_lists', 'master_items', 'forms', 'form_slugs', 'form_versions', 'form_fields',
                           'candidates', 'applications', 'application_documents', 'application_history',
                           'application_assignments', 'dashboard_configurations', 'project_assets',
                           'notification_templates', 'notification_logs', 'export_jobs']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (project_id = app_project() OR app_bypass())
                    WITH CHECK (project_id = app_project() OR app_bypass())', t);
  END LOOP;
END $$;

ALTER TABLE projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE projects FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON projects USING (id = app_project() OR app_bypass())
  WITH CHECK (id = app_project() OR app_bypass());

-- Platform events (project_id NULL) are visible only on the bypass path; a tenant sees its own events only.
ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_logs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON audit_logs USING (project_id = app_project() OR app_bypass())
  WITH CHECK (project_id = app_project() OR app_bypass() OR (project_id IS NULL AND actor_kind IN ('STAFF', 'SYSTEM')));
