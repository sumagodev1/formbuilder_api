-- Published versions of project websites (history and restore), PDF documents for websites, and platform settings.

-- Every publication of a website is kept (the newest 30 per project), so an earlier one can be restored into the draft.
CREATE TABLE project_website_versions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id    uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  version_no    integer NOT NULL CHECK (version_no > 0),
  site          jsonb NOT NULL CHECK (jsonb_typeof(site) = 'object'),
  published_at  timestamptz NOT NULL DEFAULT now(),
  published_by  uuid REFERENCES users (id) ON DELETE SET NULL,
  UNIQUE (project_id, version_no),
  UNIQUE (project_id, id)
);
ALTER TABLE project_website_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_website_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON project_website_versions USING (project_id = app_project() OR app_bypass())
  WITH CHECK (project_id = app_project() OR app_bypass());

-- The websites published so far become their version 1.
INSERT INTO project_website_versions (project_id, version_no, site, published_at, published_by)
SELECT project_id, 1, published, coalesce(published_at, now()), published_by FROM project_websites WHERE published IS NOT NULL;

-- Documents (PDF) of websites: notices, downloads. They keep their file name for the download.
ALTER TABLE project_assets ADD COLUMN file_name varchar(200);
DO $$
DECLARE c text;
BEGIN
  SELECT conname INTO c FROM pg_constraint
  WHERE conrelid = 'project_assets'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%kind%';
  IF c IS NOT NULL THEN
    EXECUTE format('ALTER TABLE project_assets DROP CONSTRAINT %I', c);
  END IF;
END $$;
ALTER TABLE project_assets ADD CONSTRAINT project_assets_kind_check CHECK (kind IN ('LOGO', 'FAVICON', 'BANNER', 'IMAGE', 'DOCUMENT'));

-- Settings of the whole platform, kept by Super Admins (name, colours, support contact, landing page texts). One row.
CREATE TABLE platform_settings (
  id          boolean PRIMARY KEY DEFAULT true CHECK (id),
  settings    jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(settings) = 'object'),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  uuid REFERENCES platform_admins (id) ON DELETE SET NULL
);
INSERT INTO platform_settings (id) VALUES (true);
