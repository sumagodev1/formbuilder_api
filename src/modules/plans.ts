import { z } from 'zod';
import { one, rows, type Db } from '../db/pool';
import { allFeatures, BILLING_PERIOD_VALUES, cleanReminderDays, MAX_REMINDERS, PLAN_FEATURE_KEYS, PLAN_STATUS_VALUES, type PlanStatus } from '../engine';
import { Api } from '../http/api';
import { AppError } from '../http/errors';
import { created, ok } from '../http/respond';
import { idParams, text, uuid } from '../lib/text';
import { audit, platformActor, sameValue } from '../services/audit';
import { expiredSql } from '../subscriptions/plans';
import { optionalRichText } from '../lib/rich-html';

/*
 * Subscription plans, kept by Super Admins: what each plan gives (limits, modules), what it costs, how long it lasts and
 * when its projects' administrators are reminded before it expires. A plan is chosen per project (Super Admin › Projects);
 * changing a plan changes it at once for every project that has it, except the limits a project has of its own.
 * Deactivating a plan takes it out of the choice for projects for a while (activating it offers it again); the projects
 * that have it keep it and can renew it. Cancelling a plan ends it for good: it is not offered, its projects keep it until
 * their subscription ends but cannot renew it, and it is never activated again (a new plan may take its name).
 */
export const plansApi = new Api('Subscription plans');
const api = plansApi;

const limit = z.number().int().positive().max(100_000_000).nullable().optional();
const features = z
  .record(z.boolean())
  .refine((f) => Object.keys(f).every((k) => PLAN_FEATURE_KEYS.includes(k)), 'Unknown module')
  .optional();
/* Without defaults: a change sends only what changes. */
const planFields = z
  .object({
    name: text('Plan name', 60),
    description: optionalRichText('Description', 1000),
    price: z.number().min(0, 'Price cannot be negative').max(100_000_000).nullable().optional(),
    currency: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z]{3}$/, 'Currency: a 3-letter code such as INR or USD')
      .optional(),
    billingPeriod: z.enum(BILLING_PERIOD_VALUES).optional(),
    durationDays: z.number().int().min(1, 'At least 1 day').max(3650, 'At most 3650 days (10 years)').nullable().optional(),
    maxForms: limit,
    maxSubmissions: limit,
    maxUsers: limit,
    maxStorageMb: limit,
    features,
    reminderDays: z
      .array(z.number().int().min(1, 'At least 1 day before').max(365, 'At most 365 days before'))
      .max(MAX_REMINDERS, `At most ${MAX_REMINDERS} reminders`)
      .optional(),
    highlights: z.array(z.string().trim().min(1).max(150, 'A line has at most 150 characters')).max(12, 'At most 12 lines').optional(),
  })
  .strict();
/* A new plan is active or inactive (prepared, offered later); a plan is cancelled only once it exists. */
const createBody = planFields.extend({ status: z.enum(['ACTIVE', 'INACTIVE']).optional() });
const changeBody = planFields.partial().extend({ status: z.enum(PLAN_STATUS_VALUES).optional() });

const COLUMNS: Record<string, string> = {
  name: 'name',
  description: 'description',
  price: 'price',
  currency: 'currency',
  billingPeriod: 'billing_period',
  durationDays: 'duration_days',
  maxForms: 'max_forms',
  maxSubmissions: 'max_submissions',
  maxUsers: 'max_users',
  maxStorageMb: 'max_storage_mb',
  reminderDays: 'reminder_days',
  highlights: 'highlights',
  status: 'status',
};

interface PlanRow {
  id: string;
  name: string;
  description: string | null;
  price: string | null;
  currency: string;
  billing_period: string;
  duration_days: number | null;
  max_forms: number | null;
  max_submissions: number | null;
  max_users: number | null;
  max_storage_mb: number | null;
  features: Record<string, unknown>;
  reminder_days: number[];
  highlights: string[];
  status: string;
  sort_order: number;
  created_at: Date;
  updated_at: Date;
  projects?: number;
}

/* As clients read it: the price a number, every module named. */
export const planOut = (p: PlanRow) => ({ ...p, price: p.price === null ? null : Number(p.price), features: allFeatures(p.features), projects: Number(p.projects ?? 0) });

const SELECT = `SELECT sp.*, (SELECT count(*) FROM projects p WHERE p.plan_id = sp.id)::int AS projects FROM subscription_plans sp`;

export async function planById(db: Db, id: string, lock = false): Promise<PlanRow> {
  const p = await one<PlanRow>(`${SELECT} WHERE sp.id = $1 ${lock ? 'FOR UPDATE OF sp' : ''}`, [id], db);
  if (!p) throw AppError.notFound('Plan not found');
  return p;
}

/* Names are unique among the plans not cancelled. */
async function nameTaken(db: Db, name: string, id: string | null) {
  const r = await one(
    `SELECT 1 FROM subscription_plans WHERE lower(btrim(name)) = lower(btrim($1)) AND status <> 'CANCELLED' AND id IS DISTINCT FROM $2::uuid`,
    [name, id],
    db,
  );
  if (r) throw AppError.validation([{ field: 'body.name', message: 'Another plan has this name' }]);
}

/* The fields a change really changes: the form sends them all, the activity list names only these. */
function changedFields(body: Partial<z.infer<typeof planFields>> & { status?: PlanStatus }, before: PlanRow): string[] {
  const was = before as unknown as Record<string, unknown>;
  return Object.keys(body).filter((k) => {
    if (k === 'features') return !sameValue(allFeatures(before.features), allFeatures({ ...before.features, ...body.features }));
    const col = COLUMNS[k];
    const stored = col ? columnValues({ [k]: (body as Record<string, unknown>)[k] } as never, null)[0] : undefined;
    return !col || !sameValue(was[col], stored?.[1]);
  });
}

/* The values to store for the fields given (reminder days put in order, the price to cents). */
function columnValues(body: Partial<z.infer<typeof planFields>> & { status?: PlanStatus }, current: Record<string, unknown> | null): [string, unknown][] {
  const out: [string, unknown][] = [];
  for (const [k, col] of Object.entries(COLUMNS)) {
    let v = (body as Record<string, unknown>)[k];
    if (v === undefined) continue;
    if (k === 'reminderDays') v = cleanReminderDays(v as number[]);
    if (k === 'price' && v !== null) v = Math.round((v as number) * 100) / 100;
    out.push([col, v]);
  }
  if (body.features) out.push(['features', JSON.stringify(allFeatures({ ...(current ?? {}), ...body.features }))]);
  return out;
}

api.get(
  '/platform/plans',
  { auth: 'platform', summary: 'Subscription plans, in their order, with how many projects have each', query: z.object({ status: z.enum(PLAN_STATUS_VALUES).optional() }).strict() },
  async ({ db, query }) => {
    const list = await rows<PlanRow>(`${SELECT} ${query.status ? 'WHERE sp.status = $1' : ''} ORDER BY sp.sort_order, lower(sp.name)`, query.status ? [query.status] : [], db);
    return ok(list.map(planOut));
  },
);

api.get('/platform/plans/:id', { auth: 'platform', summary: 'A plan and the projects that have it', params: idParams }, async ({ db, params }) => {
  const plan = await planById(db, params.id);
  const projects = await rows(
    `SELECT id, code, name, status, expires_at, ${expiredSql('')} AS expired FROM projects WHERE plan_id = $1 ORDER BY name`,
    [params.id],
    db,
  );
  return ok({ ...planOut(plan), projectList: projects });
});

api.post('/platform/plans', { auth: 'platform', summary: 'Create a subscription plan (active, or inactive to offer it later)', body: createBody, status: 201 }, async ({ db, admin, body, req }) => {
  await nameTaken(db, body.name, null);
  const values = columnValues({ reminderDays: [30, 7, 1], ...body, features: body.features ?? {} }, null);
  const cols = values.map(([c]) => c);
  const order = (await one<{ n: number }>(`SELECT coalesce(max(sort_order), 0) + 1 AS n FROM subscription_plans`, [], db))!.n;
  const row = await one<{ id: string }>(
    `INSERT INTO subscription_plans (${cols.join(', ')}, sort_order, created_by, updated_by)
     VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}, $${cols.length + 1}, $${cols.length + 2}, $${cols.length + 2}) RETURNING id`,
    [...values.map(([, v]) => v), order, admin.id],
    db,
  );
  await audit(db, req, { projectId: null, action: 'plan.created', resource: 'subscription_plan', resourceId: row!.id, actor: platformActor(admin), details: { name: body.name } });
  return created(planOut(await planById(db, row!.id)), 'Plan created');
});

api.patch(
  '/platform/plans/:id',
  {
    auth: 'platform',
    summary: 'Change a plan (it changes for every project that has it); status ACTIVE activates it, INACTIVE deactivates it, CANCELLED cancels it for good',
    params: idParams,
    body: changeBody,
  },
  async ({ db, admin, params, body, req }) => {
    const before = await planById(db, params.id, true);
    if (before.status === 'CANCELLED' && body.status && body.status !== 'CANCELLED')
      throw AppError.conflict(`The plan ${before.name} is cancelled: it cannot be activated again. Create a new plan instead.`);
    if (body.name !== undefined) await nameTaken(db, body.name, params.id);
    const values = columnValues(body, before.features);
    if (values.length) {
      await db.query(
        `UPDATE subscription_plans SET ${values.map(([c], i) => `${c} = $${i + 2}`).join(', ')}, updated_at = now(), updated_by = $${values.length + 2} WHERE id = $1`,
        [params.id, ...values.map(([, v]) => v), admin.id],
      );
    }
    const to = body.status && body.status !== before.status ? STATUS_CHANGE[body.status] : null;
    await audit(db, req, {
      projectId: null,
      action: to?.action ?? 'plan.updated',
      resource: 'subscription_plan',
      resourceId: params.id,
      actor: platformActor(admin),
      details: { name: body.name ?? before.name, ...(body.name !== undefined && body.name !== before.name ? { nameBefore: before.name } : {}), changed: changedFields(body, before), projects: before.projects, ...(to ? { from: before.status, to: body.status } : {}) },
    });
    return ok(planOut(await planById(db, params.id)), to?.message ?? 'Plan updated');
  },
);

const STATUS_CHANGE: Record<PlanStatus, { action: string; message: string }> = {
  ACTIVE: { action: 'plan.activated', message: 'Plan activated' },
  INACTIVE: { action: 'plan.deactivated', message: 'Plan deactivated' },
  CANCELLED: { action: 'plan.cancelled', message: 'Plan cancelled' },
};

/* Drag and drop: the plans in their new order. */
api.post(
  '/platform/plans/order',
  { auth: 'platform', summary: 'Put the plans in order', body: z.object({ ids: z.array(uuid('Plan')).min(1).max(200) }).strict() },
  async ({ db, admin, body, req }) => {
    await db.query(`UPDATE subscription_plans sp SET sort_order = o.n::int FROM unnest($1::uuid[]) WITH ORDINALITY AS o(id, n) WHERE sp.id = o.id`, [body.ids]);
    await audit(db, req, { projectId: null, action: 'plan.reordered', resource: 'subscription_plan', resourceId: null, actor: platformActor(admin) });
    const list = await rows<PlanRow>(`${SELECT} ORDER BY sp.sort_order, lower(sp.name)`, [], db);
    return ok(list.map(planOut), 'Order saved');
  },
);

api.delete('/platform/plans/:id', { auth: 'platform', summary: 'Delete a plan no project has', params: idParams }, async ({ db, admin, params, req }) => {
  const plan = await planById(db, params.id, true);
  if (plan.projects)
    throw AppError.dependencies(
      `${plan.projects} ${plan.projects === 1 ? 'project has' : 'projects have'} this plan. Give them another plan first, or deactivate or cancel the plan instead.`,
      [{ type: 'projects', count: Number(plan.projects) }],
    );
  await db.query(`DELETE FROM subscription_plans WHERE id = $1`, [params.id]);
  await audit(db, req, { projectId: null, action: 'plan.deleted', resource: 'subscription_plan', resourceId: params.id, actor: platformActor(admin), details: { name: plan.name } });
  return ok(null, 'Plan deleted');
});
