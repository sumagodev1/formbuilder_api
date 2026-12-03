-- Narrower scopes of roles, separate field flags, historical labels and configurable invitation / reset wording.

-- A role may be limited to some forms (NULL = every form), and may exclude fields from exports (field view and export
-- rights are separate): { "<formId>": ["<fieldKey>", …] }.
ALTER TABLE roles
  ADD COLUMN form_ids uuid[],
  ADD COLUMN export_exclude jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(export_exclude) = 'object');

-- Separate flags of a field: offered as a search field, and exportable at all.
ALTER TABLE form_fields
  ADD COLUMN is_searchable boolean NOT NULL DEFAULT true,
  ADD COLUMN is_exportable boolean NOT NULL DEFAULT true;

-- The labels of choice answers as they were when the application was submitted (renaming a master item later does not
-- change what a submitted application said): { "<fieldKey>": "Label, Label" }.
ALTER TABLE applications ADD COLUMN answer_labels jsonb;

-- Invitation and (candidate) password-reset wording per project; the link or code is always inserted by the server.
ALTER TABLE notification_templates DROP CONSTRAINT notification_templates_event_check;
ALTER TABLE notification_templates ADD CONSTRAINT notification_templates_event_check CHECK (event IN
  ('WELCOME', 'DRAFT_REMINDER', 'SUBMITTED', 'FORM_OPENING', 'FORM_CLOSING', 'STATUS_CHANGED', 'USER_INVITATION', 'PASSWORD_RESET'));

INSERT INTO notification_templates (project_id, event, name, subject, body, enabled, recipients)
SELECT p.id, 'USER_INVITATION', 'Member invitation', 'Invitation to {{project.name}}',
       E'Hello {{member.name}},\n\nYou have been invited to manage {{project.name}}. Set your password with the link below (valid 72 hours, once).',
       true, '{"candidate": false}'::jsonb
FROM projects p
WHERE NOT EXISTS (SELECT 1 FROM notification_templates t WHERE t.project_id = p.id AND t.event = 'USER_INVITATION' AND t.form_id IS NULL);

INSERT INTO notification_templates (project_id, event, name, subject, body, enabled, recipients)
SELECT p.id, 'PASSWORD_RESET', 'Candidate password reset', '{{project.name}}: your password reset code',
       E'Hello,\n\nUse the code below to choose a new password. It is valid for a few minutes. If you did not ask for it, ignore this e-mail.',
       true, '{"candidate": true}'::jsonb
FROM projects p
WHERE NOT EXISTS (SELECT 1 FROM notification_templates t WHERE t.project_id = p.id AND t.event = 'PASSWORD_RESET' AND t.form_id IS NULL);
