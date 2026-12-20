-- The built-in admin role Full access can be changed by a Super Admin: the permissions it leaves out (one row; none, or an
-- empty list = every permission, as before). What it leaves out is kept, not what it allows, so an action added to the
-- catalogue later belongs to Full access without anyone ticking it.
CREATE TABLE full_access_settings (
  id          boolean PRIMARY KEY DEFAULT true CHECK (id),
  withheld    varchar(60)[] NOT NULL DEFAULT '{}',
  updated_by  uuid REFERENCES platform_admins (id) ON DELETE SET NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
