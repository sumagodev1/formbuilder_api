-- Subscription plans: a plan can be deactivated for a while (INACTIVE: not offered to projects, activated again later)
-- besides being cancelled for good (CANCELLED: not offered, not renewed, never activated again).
ALTER TABLE subscription_plans DROP CONSTRAINT subscription_plans_status_check;
ALTER TABLE subscription_plans ADD CONSTRAINT subscription_plans_status_check CHECK (status IN ('ACTIVE', 'INACTIVE', 'CANCELLED'));

-- Until now a cancelled plan could be made available again: that is what an inactive plan is now.
UPDATE subscription_plans SET status = 'INACTIVE' WHERE status = 'CANCELLED';

-- A new plan may take the name of a cancelled one (a cancelled "Premium" and a new "Premium").
DROP INDEX subscription_plans_name;
CREATE UNIQUE INDEX subscription_plans_name ON subscription_plans (lower(btrim(name))) WHERE status <> 'CANCELLED';
