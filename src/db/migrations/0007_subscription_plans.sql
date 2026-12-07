-- Subscription plans (Free, Basic, Standard, Premium, Enterprise...), kept by Super Admins. A project may have one plan:
-- its limits and modules then follow the plan, and its owners are reminded by e-mail before it expires. A project without
-- a plan works as before: its own limits if it has any, and every module.

CREATE TABLE subscription_plans (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name             varchar(60) NOT NULL CHECK (btrim(name) <> ''),
  description      varchar(1000),
  price            numeric(12, 2) CHECK (price >= 0),
  currency         varchar(3) NOT NULL DEFAULT 'INR' CHECK (currency ~ '^[A-Z]{3}$'),
  billing_period   varchar(20) NOT NULL DEFAULT 'YEARLY'
                   CHECK (billing_period IN ('MONTHLY', 'QUARTERLY', 'HALF_YEARLY', 'YEARLY', 'ONE_TIME', 'CUSTOM')),
  -- How long a subscription lasts from its start (null: it never expires).
  duration_days    integer CHECK (duration_days > 0),
  -- Limits (null: unlimited). A project may have its own, higher or lower, which wins.
  max_forms        integer CHECK (max_forms > 0),
  max_submissions  integer CHECK (max_submissions > 0),
  max_users        integer CHECK (max_users > 0),
  max_storage_mb   integer CHECK (max_storage_mb > 0),
  -- The modules of the plan: { "website": true, "reports": false, ... }. A module not named is included.
  features         jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(features) = 'object'),
  -- E-mail the project's administrators this many days before the subscription expires.
  reminder_days    integer[] NOT NULL DEFAULT '{30,7,1}',
  -- More lines of the plan as people read it ("Priority support", "Onboarding call").
  highlights       text[] NOT NULL DEFAULT '{}',
  -- A cancelled plan cannot be chosen any more; projects that have it keep it until it is changed.
  status           varchar(20) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'CANCELLED')),
  sort_order       integer NOT NULL DEFAULT 0,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  created_by       uuid REFERENCES platform_admins (id) ON DELETE SET NULL,
  updated_by       uuid REFERENCES platform_admins (id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX subscription_plans_name ON subscription_plans (lower(btrim(name)));

ALTER TABLE projects
  ADD COLUMN plan_id uuid REFERENCES subscription_plans (id) ON DELETE RESTRICT,
  ADD COLUMN plan_started_at timestamptz,
  ADD COLUMN max_forms integer CHECK (max_forms > 0);
CREATE INDEX projects_plan ON projects (plan_id) WHERE plan_id IS NOT NULL;

-- The plan names typed so far become plans (no limits of their own, every module, never expiring), and their projects
-- get them. The projects' own limits and expiry stay as they were.
INSERT INTO subscription_plans (name, sort_order)
SELECT name, row_number() OVER (ORDER BY lower(name))
FROM (SELECT min(btrim(subscription_plan)) AS name FROM projects
      WHERE btrim(coalesce(subscription_plan, '')) <> '' GROUP BY lower(btrim(subscription_plan))) typed;
UPDATE projects p SET plan_id = sp.id, plan_started_at = p.created_at
FROM subscription_plans sp
WHERE lower(btrim(p.subscription_plan)) = lower(btrim(sp.name));
ALTER TABLE projects DROP COLUMN subscription_plan;

-- The expiry reminders sent: one per subscription end and number of days before it (0: the day it expired), so a reminder
-- is never sent twice, and a renewed subscription is reminded again.
CREATE TABLE subscription_reminders (
  project_id   uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  expires_at   timestamptz NOT NULL,
  days_before  integer NOT NULL CHECK (days_before >= 0),
  sent_at      timestamptz NOT NULL DEFAULT now(),
  recipients   integer NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id, expires_at, days_before)
);
ALTER TABLE subscription_reminders ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscription_reminders FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON subscription_reminders USING (project_id = app_project() OR app_bypass())
  WITH CHECK (project_id = app_project() OR app_bypass());
