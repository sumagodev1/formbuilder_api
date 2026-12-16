/*
 * Subscription plans: the modules a plan may include or leave out, its limits and its billing periods. Shared by the API,
 * which enforces them, and by the workspace and the Super Admin console, which show them.
 *
 * A project without a plan has every module, and only the limits the Super Admin gave the project itself. A project with
 * a plan has the plan's modules, and for each limit its own value when it has one (a Super Admin raised or lowered it for
 * this project), otherwise the plan's.
 */

export type PlanSection = 'Overview' | 'Build' | 'Administration';
export const PLAN_SECTIONS: readonly PlanSection[] = ['Overview', 'Build', 'Administration'];

export interface PlanFeatureDef {
  key: string;
  /* As the workspace sidebar names it. */
  label: string;
  /* The sidebar section it is in. */
  section: PlanSection;
  description: string;
  /* What members lose when the plan leaves the module out: these permissions, whatever their roles say. */
  permissions: readonly string[];
  /* Part of every plan: a project cannot work without it. */
  always?: boolean;
}

/*
 * Every module of the workspace sidebar, in its order (the Subscription page, which shows the plan itself, is not a
 * module). A module without permissions of its own is refused by the routes that name it (the `feature` of the API).
 */
export const PLAN_FEATURES: readonly PlanFeatureDef[] = [
  { key: 'dashboard', label: 'Dashboard', section: 'Overview', description: 'Counts and charts of the applications at a glance', permissions: ['dashboard.view'] },
  { key: 'applications', label: 'Applications', section: 'Overview', description: 'Receive, review and manage applications', permissions: [], always: true },
  { key: 'progress', label: 'Form progress', section: 'Overview', description: 'Form progress and incomplete applications', permissions: ['progress.view'] },
  { key: 'reports', label: 'Reports & analytics', section: 'Overview', description: 'Charts and summaries of the applications', permissions: ['reports.view'] },
  { key: 'forms', label: 'Forms', section: 'Build', description: 'Build, publish and run forms', permissions: [], always: true },
  { key: 'scheduling', label: 'Scheduling', section: 'Build', description: 'Opening and closing dates of forms, and the overview of when each form is open', permissions: [] },
  {
    key: 'master_data',
    label: 'Master data',
    section: 'Build',
    description: 'Shared lists (technologies, colleges, locations…) that dropdowns take their choices from',
    permissions: ['masters.view', 'masters.create', 'masters.edit', 'masters.delete'],
  },
  { key: 'website', label: 'Website', section: 'Build', description: 'A public website shown before the forms, built in the workspace', permissions: [] },
  { key: 'branding', label: 'Form branding', section: 'Build', description: 'Colours, pictures, texts and appearance of the forms, for the project and for each form', permissions: [] },
  { key: 'dashboard_settings', label: 'Dashboard settings', section: 'Build', description: 'Columns, filters and charts chosen for everyone', permissions: ['dashboard_settings.manage'] },
  { key: 'notifications', label: 'Notifications', section: 'Build', description: 'See and change the e-mails and messages sent to candidates, and their delivery log', permissions: ['notifications.view', 'notifications.manage'] },
  {
    key: 'users',
    label: 'Users',
    section: 'Administration',
    description: 'Invite and manage the members of the project. Without it, only the administrators the platform adds',
    permissions: ['users.invite', 'users.edit', 'users.deactivate', 'users.remove', 'users.reset_password', 'users.sessions', 'users.two_factor'],
  },
  { key: 'custom_roles', label: 'Roles & permissions', section: 'Administration', description: "See the roles and create the project's own. Without it, members get the built-in roles", permissions: ['roles.view', 'roles.manage'] },
  { key: 'activity_log', label: 'Activity log', section: 'Administration', description: 'Who did what in the project, and when', permissions: ['audit.view', 'audit.sign_ins'] },
  { key: 'trash', label: 'Trash', section: 'Administration', description: 'Restore deleted applications, or delete them permanently', permissions: ['applications.restore', 'applications.purge'] },
  { key: 'exports', label: 'Exports', section: 'Administration', description: 'Download applications as Excel or CSV files', permissions: ['applications.export'] },
  { key: 'settings', label: 'Settings', section: 'Administration', description: 'Project name, public path, time zone, default form and review statuses', permissions: [], always: true },
];
export const PLAN_FEATURE_KEYS: readonly string[] = PLAN_FEATURES.map((f) => f.key);

export type PlanFeatures = Record<string, boolean>;

export const featureOf = (key: string): PlanFeatureDef | undefined => PLAN_FEATURES.find((f) => f.key === key);
export const featureOfPermission = (permission: string): PlanFeatureDef | undefined => PLAN_FEATURES.find((f) => f.permissions.includes(permission));

/* A module the plan does not name is included (a module added later is not taken away from existing plans); a module of every plan always is. */
export function featureIncluded(features: Record<string, unknown> | null | undefined, key: string): boolean {
  return !!featureOf(key)?.always || !features || features[key] !== false;
}

/* Every module, each included or not. */
export function allFeatures(features: Record<string, unknown> | null | undefined): PlanFeatures {
  return Object.fromEntries(PLAN_FEATURES.map((f) => [f.key, featureIncluded(features, f.key)]));
}

/* The permissions the plan's left-out modules take away. */
export function blockedPermissions(features: Record<string, unknown> | null | undefined): Set<string> {
  return new Set(PLAN_FEATURES.filter((f) => !featureIncluded(features, f.key)).flatMap((f) => [...f.permissions]));
}


export interface PlanLimitDef {
  key: 'maxForms' | 'maxSubmissions' | 'maxUsers' | 'maxStorageMb';
  column: 'max_forms' | 'max_submissions' | 'max_users' | 'max_storage_mb';
  label: string;
  /* How it reads in a sentence: "up to 500 active members", "up to 1 form". */
  noun: string;
  one: string;
}
export const PLAN_LIMITS: readonly PlanLimitDef[] = [
  { key: 'maxForms', column: 'max_forms', label: 'Max forms', noun: 'forms', one: 'form' },
  { key: 'maxSubmissions', column: 'max_submissions', label: 'Max submissions', noun: 'submitted applications', one: 'submitted application' },
  { key: 'maxUsers', column: 'max_users', label: 'Max users', noun: 'active members', one: 'active member' },
  { key: 'maxStorageMb', column: 'max_storage_mb', label: 'Max storage (MB)', noun: 'MB of uploaded documents', one: 'MB of uploaded documents' },
];
export type PlanLimitKey = PlanLimitDef['key'];
export const limitOf = (key: PlanLimitKey): PlanLimitDef => PLAN_LIMITS.find((l) => l.key === key)!;

export const BILLING_PERIODS = [
  { value: 'MONTHLY', label: 'Monthly', days: 30 },
  { value: 'QUARTERLY', label: 'Quarterly', days: 90 },
  { value: 'HALF_YEARLY', label: 'Half-yearly', days: 182 },
  { value: 'YEARLY', label: 'Yearly', days: 365 },
  { value: 'ONE_TIME', label: 'One time', days: null },
  { value: 'CUSTOM', label: 'Custom', days: null },
] as const;
export type BillingPeriod = (typeof BILLING_PERIODS)[number]['value'];
export const BILLING_PERIOD_VALUES = BILLING_PERIODS.map((b) => b.value) as [BillingPeriod, ...BillingPeriod[]];
export const billingLabel = (v: string) => BILLING_PERIODS.find((b) => b.value === v)?.label ?? v;

/*
 * The status of a plan. ACTIVE: offered to projects. INACTIVE (deactivated): not offered for a while; the projects that
 * have it keep it and can renew it; it can be activated again. CANCELLED: discontinued for good; the projects that have it
 * keep it until their subscription ends but cannot renew it; it is never activated again.
 */
export const PLAN_STATUSES = [
  { value: 'ACTIVE', label: 'Active' },
  { value: 'INACTIVE', label: 'Inactive' },
  { value: 'CANCELLED', label: 'Cancelled' },
] as const;
export type PlanStatus = (typeof PLAN_STATUSES)[number]['value'];
export const PLAN_STATUS_VALUES = PLAN_STATUSES.map((s) => s.value) as [PlanStatus, ...PlanStatus[]];
export const planStatusLabel = (v: string) => PLAN_STATUSES.find((s) => s.value === v)?.label ?? v;

/* Reminder days: whole days before the expiry, newest first, without repeats (1 to 365, at most 6 of them). */
export const MAX_REMINDERS = 6;
export function cleanReminderDays(days: readonly number[]): number[] {
  return [...new Set(days.filter((d) => Number.isInteger(d) && d >= 1 && d <= 365))].sort((a, b) => b - a).slice(0, MAX_REMINDERS);
}

/* "₹4,999 / yearly", "Free", "On request". */
export function priceLabel(price: number | string | null | undefined, currency: string, period: string): string {
  if (price === null || price === undefined || price === '') return 'Price on request';
  const n = Number(price);
  if (!Number.isFinite(n)) return 'Price on request';
  if (n === 0) return 'Free';
  let amount: string;
  try {
    amount = new Intl.NumberFormat('en-IN', { style: 'currency', currency, maximumFractionDigits: n % 1 ? 2 : 0 }).format(n);
  } catch {
    amount = `${currency} ${n}`;
  }
  return period === 'ONE_TIME' || period === 'CUSTOM' ? amount : `${amount} / ${billingLabel(period).toLowerCase()}`;
}
