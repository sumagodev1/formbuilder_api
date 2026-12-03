-- Application numbers are unique within a project (uq_applications_number). A counter per form gave two forms of the same
-- project the same numbers (APP-000001 twice); the counter now belongs to the project: one sequence of numbers for every
-- form of the project, whatever their prefixes. forms.next_application_seq is kept (not read any more) so that a server
-- still running the previous code keeps working while the new one starts.
ALTER TABLE projects ADD COLUMN next_application_seq integer NOT NULL DEFAULT 1 CHECK (next_application_seq > 0);
UPDATE projects p SET next_application_seq = coalesce((SELECT max(f.next_application_seq) FROM forms f WHERE f.project_id = p.id), 1)
  + coalesce((SELECT count(*) FROM forms f WHERE f.project_id = p.id AND f.next_application_seq > 1), 0)::int;
COMMENT ON COLUMN forms.next_application_seq IS 'Not used since migration 0002: projects.next_application_seq numbers applications.';
