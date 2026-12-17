-- Descriptions are formatted text from the description editor (HTML: bold, lists, links, fonts…). Their limits count the
-- words, not the formatting, and are checked by the API (optionalRichText, richHtmlMax); the columns only need to hold
-- the markup. varchar(n) → text is a change of the column's type modifier only: no table is rewritten.
ALTER TABLE projects ALTER COLUMN description TYPE text;
ALTER TABLE roles ALTER COLUMN description TYPE text;
ALTER TABLE master_lists ALTER COLUMN description TYPE text;
ALTER TABLE forms ALTER COLUMN description TYPE text;
ALTER TABLE subscription_plans ALTER COLUMN description TYPE text;
ALTER TABLE admin_roles ALTER COLUMN description TYPE text;
ALTER TABLE people_views ALTER COLUMN description TYPE text;
