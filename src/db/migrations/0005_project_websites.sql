-- A project's public website, shown at /{projectSlug} before its forms when the project switches it on. Administrators
-- edit a draft; visitors see the published copy. Both are checked against the section catalogue (src/engine/website.ts)
-- by the server: declarative data only, never HTML, scripts or CSS.
CREATE TABLE project_websites (
  project_id    uuid PRIMARY KEY REFERENCES projects (id) ON DELETE CASCADE,
  enabled       boolean NOT NULL DEFAULT false,
  draft         jsonb NOT NULL CHECK (jsonb_typeof(draft) = 'object'),
  published     jsonb CHECK (published IS NULL OR jsonb_typeof(published) = 'object'),
  revision      integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  published_at  timestamptz,
  published_by  uuid REFERENCES users (id) ON DELETE SET NULL,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  updated_by    uuid REFERENCES users (id) ON DELETE SET NULL,
  -- Visitors can only be sent to a website that has been published.
  CHECK (NOT enabled OR published IS NOT NULL)
);
ALTER TABLE project_websites ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_websites FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON project_websites USING (project_id = app_project() OR app_bypass())
  WITH CHECK (project_id = app_project() OR app_bypass());

-- Pictures of the website are project images like the logo and banner.
DO $$
DECLARE c text;
BEGIN
  SELECT conname INTO c FROM pg_constraint
  WHERE conrelid = 'project_assets'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%kind%';
  IF c IS NOT NULL THEN
    EXECUTE format('ALTER TABLE project_assets DROP CONSTRAINT %I', c);
  END IF;
END $$;
ALTER TABLE project_assets ADD CONSTRAINT project_assets_kind_check CHECK (kind IN ('LOGO', 'FAVICON', 'BANNER', 'IMAGE'));
