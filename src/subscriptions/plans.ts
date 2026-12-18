import { env } from '../config/env';
import { one, type Db } from '../db/pool';
import { allFeatures, blockedPermissions, featureOf, featureOfPermission, limitOf, PLAN_LIMITS, type PlanFeatures, type PlanLimitKey } from '../engine';
import { AppError, ERROR_CODES } from '../http/errors';

/*
 * A project's subscription plan as requests use it: the modules it includes (members lose the permissions of the others,
 * whatever their roles say) and the limits that apply (the project's own value when a Super Admin set one, otherwise the
 * plan's). A project without a plan: every module, its own limits only.
 */
/*
 * Subscription plans switched on (SUBSCRIPTIONS_ENABLED). Off: no project expires, no plan takes a module away and no
 * limit applies (the stored plans, expiry dates and limits are kept and apply again once it is switched on).
 */
export const subscriptionsOn = (): boolean => env.SUBSCRIPTIONS_ENABLED;

const expiryColumn = (alias: string) => (alias ? `${alias}.expires_at` : 'expires_at');
/* SQL: whether the project (`alias`; '' for the table's own column) has expired: never while subscriptions are off. */
export const expiredSql = (alias = 'p') => (subscriptionsOn() ? `(${expiryColumn(alias)} IS NOT NULL AND ${expiryColumn(alias)} <= now())` : 'false');
/* SQL: the opposite, it has not expired. */
export const unexpiredSql = (alias = 'p') => (subscriptionsOn() ? `(${expiryColumn(alias)} IS NULL OR ${expiryColumn(alias)} > now())` : 'true');

export interface ProjectPlan {
  id: string;
  name: string;
  features: PlanFeatures;
  /* The permissions its left-out modules take away. */
  blocked: Set<string>;
}

export function projectPlan(row: { plan_id: string | null; plan_name: string | null; plan_features: Record<string, unknown> | null }): ProjectPlan | null {
  if (!row.plan_id || !subscriptionsOn()) return null;
  return { id: row.plan_id, name: row.plan_name ?? 'Plan', features: allFeatures(row.plan_features), blocked: blockedPermissions(row.plan_features) };
}

/* The plan of a project (inside its tenant transaction, or a system one). */
export async function loadProjectPlan(db: Db, projectId: string): Promise<ProjectPlan | null> {
  const row = await one<{ plan_id: string | null; plan_name: string | null; plan_features: Record<string, unknown> | null }>(
    `SELECT p.plan_id, sp.name AS plan_name, sp.features AS plan_features FROM projects p LEFT JOIN subscription_plans sp ON sp.id = p.plan_id WHERE p.id = $1`,
    [projectId],
    db,
  );
  return row ? projectPlan(row) : null;
}

const CONTACT = 'Contact the platform administrator';

export function featureError(plan: { name: string }, feature: string): AppError {
  const label = featureOf(feature)?.label ?? feature;
  return AppError.forbidden(`The module "${label}" is not included in your plan (${plan.name}). ${CONTACT} to upgrade.`, ERROR_CODES.PLAN_FEATURE);
}

/* The error for a permission the plan takes away (null when the plan is not why it is missing). */
export function blockedByPlan(plan: ProjectPlan | null, permission: string): AppError | null {
  if (!plan?.blocked.has(permission)) return null;
  return featureError(plan, featureOfPermission(permission)?.key ?? permission);
}

export const requireFeature = (plan: ProjectPlan | null, feature: string) => {
  if (plan && plan.features[feature] === false) throw featureError(plan, feature);
};

/* ---------------------------------------------------------------------------------------------------------- limits */

export interface Limits {
  plan_name: string | null;
  max_forms: number | null;
  max_submissions: number | null;
  max_users: number | null;
  max_storage_mb: number | null;
  storage_bytes: number;
}

/* The limits that apply to `p` (projects) joined to `sp` (its plan): none while subscriptions are off. */
export const limitColumns = () =>
  subscriptionsOn()
    ? `sp.name AS plan_name, coalesce(p.max_forms, sp.max_forms) AS max_forms,
  coalesce(p.max_submissions, sp.max_submissions) AS max_submissions, coalesce(p.max_users, sp.max_users) AS max_users,
  coalesce(p.max_storage_mb, sp.max_storage_mb) AS max_storage_mb`
    : `NULL::text AS plan_name, NULL::int AS max_forms, NULL::int AS max_submissions, NULL::int AS max_users, NULL::int AS max_storage_mb`;
export const PLAN_JOIN = 'LEFT JOIN subscription_plans sp ON sp.id = p.plan_id';

/* `lock`: the project row stays locked until the transaction ends (two requests do not both take the last place). */
export async function projectLimits(db: Db, projectId: string, lock = false): Promise<Limits> {
  const row = await one<Limits>(
    `SELECT ${limitColumns()}, p.storage_bytes FROM projects p ${PLAN_JOIN} WHERE p.id = $1 ${lock ? 'FOR UPDATE OF p' : ''}`,
    [projectId],
    db,
  );
  if (!row) throw AppError.notFound('Project not found');
  return { ...row, storage_bytes: Number(row.storage_bytes) };
}

/* "Your plan (Premium) allows up to 500 active members. Contact the platform administrator to increase this limit." */
export function limitError(key: PlanLimitKey, limit: number, planName: string | null): AppError {
  const who = planName ? `Your plan (${planName})` : 'This project';
  return AppError.conflict(`${who} allows up to ${limit.toLocaleString('en-IN')} ${limit === 1 ? limitOf(key).one : limitOf(key).noun}. ${CONTACT} to increase this limit.`, ERROR_CODES.LIMIT_REACHED);
}

/* ---------------------------------------------------------------------------------------------------------- expiry */

export const dayOf = (d: Date | string, timeZone: string) => {
  try {
    return new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone }).format(new Date(d));
  } catch {
    return new Date(d).toISOString().slice(0, 10);
  }
};

/* Why members cannot work in an expired project. */
export function expiredMessage(planName: string | null, expiresAt: Date | string | null, timeZone: string): string {
  if (!planName || !expiresAt) return 'This project is not active. Contact the platform administrator.';
  return `The subscription of this project (${planName}) expired on ${dayOf(expiresAt, timeZone)}. ${CONTACT} to renew it.`;
}

/* ---------------------------------------------------------------------------------------------------- subscription */

export interface LimitUsage {
  key: PlanLimitKey;
  label: string;
  noun: string;
  /* What applies: the project's own value, else the plan's (null: unlimited). */
  limit: number | null;
  own: number | null;
  plan: number | null;
  used: number;
}

/*
 * A project's subscription as the Super Admin console and the workspace show it: the plan (null: none), its dates, and for
 * each limit what applies and how much is used (counted the way the limits are enforced).
 */
export async function subscriptionOf(db: Db, projectId: string) {
  const r = await one<Record<string, unknown> & { plan_id: string | null; expires_at: Date | null; expired: boolean; storage_bytes: string | number }>(
    `SELECT p.plan_id, p.plan_started_at, p.expires_at, ${expiredSql('p')} AS expired, p.timezone, p.storage_bytes,
            p.max_forms AS own_max_forms, p.max_submissions AS own_max_submissions, p.max_users AS own_max_users, p.max_storage_mb AS own_max_storage_mb,
            sp.name, sp.description, sp.price, sp.currency, sp.billing_period, sp.duration_days, sp.features, sp.highlights, sp.reminder_days,
            sp.status AS plan_status, sp.max_forms AS plan_max_forms, sp.max_submissions AS plan_max_submissions, sp.max_users AS plan_max_users,
            sp.max_storage_mb AS plan_max_storage_mb,
            (SELECT count(*)::int FROM forms f WHERE f.project_id = p.id) AS used_max_forms,
            (SELECT count(*)::int FROM applications a WHERE a.project_id = p.id AND a.status = 'SUBMITTED') AS used_max_submissions,
            (SELECT count(*)::int FROM project_memberships m WHERE m.project_id = p.id AND m.status = 'ACTIVE') AS used_max_users
     FROM projects p ${PLAN_JOIN} WHERE p.id = $1`,
    [projectId],
    db,
  );
  if (!r) throw AppError.notFound('Project not found');
  const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  const limits: LimitUsage[] = PLAN_LIMITS.map((l) => {
    const own = num(r[`own_${l.column}`]);
    const plan = r.plan_id ? num(r[`plan_${l.column}`]) : null;
    const used = l.key === 'maxStorageMb' ? Math.round((Number(r.storage_bytes) / (1024 * 1024)) * 10) / 10 : Number(r[`used_${l.column}`] ?? 0);
    return { key: l.key, label: l.label, noun: l.noun, limit: own ?? plan, own, plan, used };
  });
  const expiresAt = r.expires_at ? new Date(r.expires_at) : null;
  return {
    plan: r.plan_id
      ? {
          id: r.plan_id,
          name: r.name as string,
          description: r.description as string | null,
          price: num(r.price),
          currency: r.currency as string,
          billing_period: r.billing_period as string,
          duration_days: num(r.duration_days),
          status: r.plan_status as string,
          features: allFeatures(r.features as Record<string, unknown>),
          highlights: (r.highlights as string[]) ?? [],
          reminder_days: (r.reminder_days as number[]) ?? [],
        }
      : null,
    startedAt: r.plan_started_at ?? null,
    expiresAt,
    expired: r.expired,
    daysLeft: expiresAt && !r.expired ? Math.ceil((expiresAt.getTime() - Date.now()) / 86_400_000) : null,
    limits,
  };
}
