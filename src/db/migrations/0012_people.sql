-- People (Super Admin): one record per applicant across every project, linked to their submitted applications. The
-- answers stay where they are (applications.answers): a person holds only who they are (name, e-mail, mobile), so an
-- application is never copied and an edit of it shows at once. Only the platform (bypass path) reads these tables.

CREATE SEQUENCE people_code_seq;

CREATE TABLE people (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- The Person ID shown to the Super Admin: P-000001, P-000002, … (never reused).
  code             varchar(20) NOT NULL UNIQUE DEFAULT 'P-' || lpad(nextval('people_code_seq')::text, 6, '0'),
  name             varchar(150),
  -- Identity: the e-mail (lower case) and the mobile number (digits only) an application is matched on.
  email            varchar(254) CHECK (email = lower(email)),
  mobile           varchar(20) CHECK (mobile ~ '^[0-9]{6,20}$'),
  first_applied_at timestamptz,
  last_applied_at  timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
ALTER SEQUENCE people_code_seq OWNED BY people.code;
CREATE INDEX ix_people_email ON people (email) WHERE email IS NOT NULL;
CREATE INDEX ix_people_mobile ON people (mobile) WHERE mobile IS NOT NULL;
CREATE TRIGGER people_updated_at BEFORE UPDATE ON people FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Which person submitted which application. The application keeps its project: removed with the application (permanent
-- deletion), never with the person (a merge moves the links).
CREATE TABLE person_applications (
  application_id  uuid PRIMARY KEY,
  project_id      uuid NOT NULL,
  person_id       uuid NOT NULL REFERENCES people (id) ON DELETE RESTRICT,
  -- How the link was made: NEW (a new person), EMAIL, MOBILE or BOTH (matched), MANUAL (merged or separated by a Super Admin).
  matched_by      varchar(10) NOT NULL CHECK (matched_by IN ('NEW', 'EMAIL', 'MOBILE', 'BOTH', 'MANUAL')),
  linked_at       timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (project_id, application_id) REFERENCES applications (project_id, id) ON DELETE CASCADE
);
CREATE INDEX ix_person_applications_person ON person_applications (person_id);
CREATE INDEX ix_person_applications_project ON person_applications (project_id);

-- Two people who share an e-mail or a mobile number are possible duplicates, until a Super Admin merges them or says
-- they are different people (person_a < person_b).
CREATE TABLE people_distinct (
  person_a    uuid NOT NULL REFERENCES people (id) ON DELETE CASCADE,
  person_b    uuid NOT NULL REFERENCES people (id) ON DELETE CASCADE,
  decided_by  uuid REFERENCES platform_admins (id) ON DELETE SET NULL,
  decided_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (person_a, person_b),
  CHECK (person_a < person_b)
);
CREATE INDEX ix_people_distinct_b ON people_distinct (person_b);

-- The People fields (filters, quick filters, columns): one row; none = the defaults, made from the fields in use.
CREATE TABLE people_settings (
  id          boolean PRIMARY KEY DEFAULT true CHECK (id),
  fields      jsonb NOT NULL CHECK (jsonb_typeof(fields) = 'array'),
  -- A form field no People field uses becomes a filter of its own, without a change here.
  auto_fields boolean NOT NULL DEFAULT true,
  updated_by  uuid REFERENCES platform_admins (id) ON DELETE SET NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Saved views of the People list (filters, columns, sorting), shared by every Super Admin.
CREATE TABLE people_views (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        varchar(80) NOT NULL,
  description varchar(300),
  state       jsonb NOT NULL CHECK (jsonb_typeof(state) = 'object'),
  created_by  uuid REFERENCES platform_admins (id) ON DELETE SET NULL,
  updated_by  uuid REFERENCES platform_admins (id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_people_views_name ON people_views (lower(name));
CREATE TRIGGER people_views_updated_at BEFORE UPDATE ON people_views FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- A person's link is a row of their project (a tenant sees its own links only); everything else is the platform's.
ALTER TABLE person_applications ENABLE ROW LEVEL SECURITY;
ALTER TABLE person_applications FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON person_applications USING (project_id = app_project() OR app_bypass())
  WITH CHECK (project_id = app_project() OR app_bypass());
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['people', 'people_distinct', 'people_settings', 'people_views']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY platform_only ON %I USING (app_bypass()) WITH CHECK (app_bypass())', t);
  END LOOP;
END $$;

-- Submitted applications not yet linked to a person are found by this index (existing ones are linked in batches).
CREATE INDEX ix_applications_submitted ON applications (submitted_at, id) WHERE status = 'SUBMITTED';
