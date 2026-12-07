import { describe, expect, it } from 'vitest';
import { withSystem } from '../src/db/pool';
import { testOutbox } from '../src/services/mailer';
import { remindSubscriptions } from '../src/subscriptions/reminders';
import { call, createProject, superAdmin, unique, useDatabase, type TestProject } from './helpers/setup';

useDatabase();

/* Subscription plans: kept by Super Admins, chosen per project; limits, modules, expiry and reminders follow the plan. */
const DAY = 86_400_000;
let root: string;
let basic: { id: string; name: string };
let premium: { id: string };

const plan = (body: Record<string, unknown>) => call('post', '/platform/plans', root).send(body);
const newProject = async (planId: string | null, extra: Record<string, unknown> = {}) => {
  const code = unique('S').toUpperCase().slice(0, 12);
  const adminEmail = `${unique('owner')}@example.test`;
  const r = await call('post', '/platform/projects', root).send({ name: `Plan project ${code}`, code, planId, admin: { name: 'Owner', email: adminEmail, mode: 'password', password: 'Secret12345' }, ...extra });
  return { r, adminEmail };
};
const signIn = async (email: string, projectId: string) => {
  const login = await call('post', '/manage/auth/login').send({ email, password: 'Secret12345' });
  await call('post', '/manage/auth/password', login.body.data.token).send({ currentPassword: 'Secret12345', newPassword: 'Secret123456' });
  const again = await call('post', '/manage/auth/login').send({ email, password: 'Secret123456' });
  if (again.body.data.activeProjectId === projectId) return again.body.data.token as string;
  return (await call('post', '/manage/auth/select-project', again.body.data.token).send({ projectId })).body.data.token as string;
};
const adminRole = async (token: string) => ((await call('get', '/manage/roles', token)).body.data as { id: string; system_key: string | null }[]).find((r) => r.system_key === 'project_admin')!.id;
const addMember = async (token: string, roleId: string) =>
  call('post', '/manage/members', token).send({ name: 'Team Member', email: `${unique('m')}@example.test`, mode: 'password', password: 'Temporary123', roleIds: [roleId] });

describe('subscription plans (Super Admin)', () => {
  it('creates plans with limits, modules, duration and reminder days; names are unique', async () => {
    root = await superAdmin();
    const r = await plan({
      name: 'Basic',
      description: 'For small programmes',
      price: 4999,
      billingPeriod: 'YEARLY',
      durationDays: 365,
      maxForms: 1,
      maxUsers: 2,
      maxSubmissions: 500,
      maxStorageMb: 100,
      features: { website: false, reports: false, custom_roles: false },
      reminderDays: [1, 30, 7, 7],
      highlights: ['E-mail support'],
    });
    expect(r.status).toBe(201);
    basic = r.body.data;
    expect(r.body.data).toMatchObject({ name: 'Basic', price: 4999, currency: 'INR', duration_days: 365, max_users: 2, reminder_days: [30, 7, 1], status: 'ACTIVE', projects: 0 });
    /* Every module is named; the ones not chosen are included. */
    expect(r.body.data.features).toMatchObject({ website: false, reports: false, custom_roles: false, exports: true, master_data: true });

    premium = (await plan({ name: 'Premium', durationDays: 30, maxUsers: 500 })).body.data;
    expect((await plan({ name: ' basic ' })).body.error.details).toEqual([{ field: 'body.name', message: 'Another plan has this name' }]);
    expect((await plan({ name: 'Odd', features: { teleport: true } })).status).toBe(422);
    expect((await plan({ name: 'Odd', durationDays: 0 })).status).toBe(422);

    const list = (await call('get', '/platform/plans', root)).body.data.map((p: { name: string }) => p.name);
    expect(list).toEqual(['Basic', 'Premium']);
    const reordered = await call('post', '/platform/plans/order', root).send({ ids: [premium.id, basic.id] });
    expect(reordered.body.data.map((p: { name: string }) => p.name)).toEqual(['Premium', 'Basic']);
  });

  it('a project with a plan: the expiry follows the plan, the plan can change; an inactive or cancelled plan is not offered', async () => {
    const { r } = await newProject(premium.id);
    expect(r.status).toBe(201);
    const project = `/platform/projects/${r.body.data.id}`;
    const detail = (await call('get', project, root)).body.data;
    expect(detail.plan_id).toBe(premium.id);
    expect(Math.abs(new Date(detail.expires_at).getTime() - (Date.now() + 30 * DAY))).toBeLessThan(60_000);
    expect(detail.subscription.plan.name).toBe('Premium');
    expect(detail.subscription.limits.find((l: { key: string }) => l.key === 'maxUsers')).toMatchObject({ limit: 500, plan: 500, own: null, used: 1 });

    /* Without a plan: no expiry unless one is given. */
    const none = await newProject(null);
    expect((await call('get', `/platform/projects/${none.r.body.data.id}`, root)).body.data).toMatchObject({ plan_id: null, expires_at: null });

    const names = async (status: string) => (await call('get', `/platform/plans?status=${status}`, root)).body.data.map((p: { name: string }) => p.name);
    const setStatus = (id: string, status: string) => call('patch', `/platform/plans/${id}`, root).send({ status });

    /* Deactivated: not offered to other projects; its projects keep it and can renew it; activated again. */
    const off = await setStatus(premium.id, 'INACTIVE');
    expect(off.body).toMatchObject({ message: 'Plan deactivated', data: { status: 'INACTIVE' } });
    expect((await newProject(premium.id)).r.body.error.details[0].message).toBe('The plan Premium is inactive: activate it or choose another plan');
    expect((await call('patch', project, root).send({ name: 'Still premium', planId: premium.id })).status).toBe(200);
    expect((await call('post', `${project}/subscription/renew`, root).send({})).status).toBe(200);
    expect(await names('ACTIVE')).toEqual(['Basic']);
    expect(await names('INACTIVE')).toEqual(['Premium']);
    const on = await setStatus(premium.id, 'ACTIVE');
    expect(on.body).toMatchObject({ message: 'Plan activated', data: { status: 'ACTIVE' } });
    expect(await names('ACTIVE')).toEqual(['Premium', 'Basic']);

    /* A plan can be prepared inactive and offered later; a new plan cannot start cancelled. */
    const draft = await plan({ name: 'Enterprise', status: 'INACTIVE' });
    expect(draft.body.data.status).toBe('INACTIVE');
    expect((await plan({ name: 'Gone', status: 'CANCELLED' })).status).toBe(422);
    expect((await call('delete', `/platform/plans/${draft.body.data.id}`, root)).status).toBe(200);

    /* Cancelled: its projects keep it until it ends, but it is not renewed, not offered and never activated again. */
    const cancel = await setStatus(premium.id, 'CANCELLED');
    expect(cancel.body.message).toBe('Plan cancelled');
    expect((await newProject(premium.id)).r.body.error.details[0].message).toBe('The plan Premium is cancelled: choose another plan');
    expect((await call('patch', project, root).send({ name: 'Still premium', planId: premium.id })).status).toBe(200);
    const renew = await call('post', `${project}/subscription/renew`, root).send({});
    expect(renew.status).toBe(409);
    expect(renew.body.message).toBe('The plan Premium is cancelled and cannot be renewed: give the project another plan.');
    for (const status of ['ACTIVE', 'INACTIVE']) {
      const again = await setStatus(premium.id, status);
      expect(again.status).toBe(409);
      expect(again.body.message).toBe('The plan Premium is cancelled: it cannot be activated again. Create a new plan instead.');
    }
    expect(await names('CANCELLED')).toEqual(['Premium']);
    /* Its name is free for a new plan. */
    const next = await plan({ name: 'Premium' });
    expect(next.status).toBe(201);
    expect((await call('delete', `/platform/plans/${next.body.data.id}`, root)).status).toBe(200);

    /* A plan in use cannot be deleted. */
    const del = await call('delete', `/platform/plans/${premium.id}`, root);
    expect(del.status).toBe(409);
    expect(del.body.error.code).toBe('DEPENDENCIES');
    /* Moving the project to another plan starts a new subscription. */
    const moved = await call('patch', project, root).send({ planId: basic.id });
    expect(moved.body.data.subscription.plan.name).toBe('Basic');
    expect(Math.abs(new Date(moved.body.data.expires_at).getTime() - (Date.now() + 365 * DAY))).toBeLessThan(60_000);
    expect((await call('delete', `/platform/plans/${premium.id}`, root)).status).toBe(200);
  });
});

describe('a project works according to its plan', () => {
  let p: { id: string; token: string; adminEmail: string };

  it('limits users and forms, with a message naming the plan; a Super Admin can raise a limit for the project', async () => {
    const { r, adminEmail } = await newProject(basic.id);
    p = { id: r.body.data.id, adminEmail, token: await signIn(adminEmail, r.body.data.id) };
    const role = await adminRole(p.token);
    expect((await addMember(p.token, role)).status).toBe(201);
    const third = await addMember(p.token, role);
    expect(third.status).toBe(409);
    expect(third.body).toMatchObject({ error: { code: 'LIMIT_REACHED' }, message: 'Your plan (Basic) allows up to 2 active members. Contact the platform administrator to increase this limit.' });
    /* Raised for this project only. */
    await call('patch', `/platform/projects/${p.id}`, root).send({ maxUsers: 3 });
    expect((await addMember(p.token, role)).status).toBe(201);

    expect((await call('post', '/manage/forms', p.token).send({ name: 'First form' })).status).toBe(201);
    const second = await call('post', '/manage/forms', p.token).send({ name: 'Second form' });
    expect(second.status).toBe(409);
    expect(second.body.message).toBe('Your plan (Basic) allows up to 1 form. Contact the platform administrator to increase this limit.');
  });

  it('leaves out the modules the plan does not include, whatever the roles say', async () => {
    const ctx = (await call('get', '/manage/context', p.token)).body.data;
    expect(ctx.plan).toMatchObject({ name: 'Basic', features: { website: false, reports: false, exports: true } });
    expect(ctx.permissions).not.toContain('reports.view');
    expect(ctx.permissions).not.toContain('roles.manage');
    expect(ctx.permissions).toContain('applications.export');
    const website = await call('get', '/manage/website', p.token);
    expect(website.status).toBe(403);
    expect(website.body).toMatchObject({ error: { code: 'PLAN_FEATURE' }, message: 'The module "Website" is not included in your plan (Basic). Contact the platform administrator to upgrade.' });
    expect((await call('post', '/manage/roles', p.token).send({ name: 'Reviewer', permissions: ['applications.view'] })).body.error.code).toBe('PLAN_FEATURE');
    /* The public address goes straight to the forms. */
    const slug = (await call('get', `/platform/projects/${p.id}`, root)).body.data.slug;
    expect((await call('get', `/public/site/${slug}`)).body.data.mode).toBe('form');

    /* The workspace shows the subscription. */
    const sub = (await call('get', '/manage/subscription', p.token)).body.data;
    expect(sub.plan).toMatchObject({ name: 'Basic', highlights: ['E-mail support'] });
    expect(sub.limits.map((l: { key: string; limit: number; used: number }) => `${l.key}:${l.used}/${l.limit}`)).toEqual(['maxForms:1/1', 'maxSubmissions:0/500', 'maxUsers:3/3', 'maxStorageMb:0/100']);

    /* The plan gets the website: at once, for every project that has it. */
    await call('patch', `/platform/plans/${basic.id}`, root).send({ features: { website: true } });
    expect((await call('get', '/manage/website', p.token)).status).toBe(200);
    expect((await call('get', `/platform/plans/${basic.id}`, root)).body.data.features).toMatchObject({ website: true, reports: false });
  });

  it('every page of the workspace sidebar is a module of the plan; Applications, Forms and Settings are in every plan', async () => {
    const starter = await plan({
      name: 'Starter',
      features: { dashboard: false, scheduling: false, branding: false, notifications: false, users: false, trash: false, forms: false, settings: false },
    });
    expect(starter.status).toBe(201);
    expect(starter.body.data.features).toMatchObject({ dashboard: false, scheduling: false, branding: false, users: false, trash: false, applications: true, forms: true, settings: true, exports: true });
    const { r, adminEmail } = await newProject(starter.body.data.id);
    const token = await signIn(adminEmail, r.body.data.id);
    const ctx = (await call('get', '/manage/context', token)).body.data;
    for (const gone of ['dashboard.view', 'notifications.view', 'users.invite', 'applications.restore', 'applications.purge']) expect(ctx.permissions).not.toContain(gone);
    for (const kept of ['forms.create', 'applications.view', 'settings.edit', 'users.view', 'roles.view']) expect(ctx.permissions).toContain(kept);

    const refused = async (res: { status: number; body: { error: { code: string }; message: string } }, module: string) => {
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ error: { code: 'PLAN_FEATURE' }, message: `The module "${module}" is not included in your plan (Starter). Contact the platform administrator to upgrade.` });
    };
    await refused(await call('get', '/manage/notifications', token), 'Notifications');
    await refused(await addMember(token, await adminRole(token)), 'Users');
    await refused(await call('put', '/manage/branding', token).send({ headline: 'Welcome' }), 'Form branding');
    /* The members stay listed (to assign applications), the built-in roles too. */
    expect((await call('get', '/manage/members', token)).status).toBe(200);

    /* A form: no opening or closing date, no branding of its own; everything else as usual. */
    const form = (await call('post', '/manage/forms', token).send({ name: 'Starter form' })).body.data;
    await refused(await call('get', `/manage/dashboard?formId=${form.id}`, token), 'Dashboard');
    const settings = (body: Record<string, unknown>) => call('patch', `/manage/forms/${form.id}/settings`, token).send(body);
    await refused(await settings({ opensLocal: '2030-01-01T10:00' }), 'Scheduling');
    await refused(await settings({ closesLocal: '2030-01-01T10:00' }), 'Scheduling');
    await refused(await settings({ branding: { headline: 'Apply now' } }), 'Form branding');
    expect((await settings({ name: 'Renamed form', opensLocal: null, closesLocal: null, branding: { headline: null } })).status).toBe(200);

    /* Given the modules: at once. */
    await call('patch', `/platform/plans/${starter.body.data.id}`, root).send({ features: { scheduling: true, branding: true, dashboard: true } });
    expect((await settings({ opensLocal: '2030-01-01T10:00', branding: { headline: 'Apply now' } })).status).toBe(200);
    expect((await call('get', `/manage/dashboard?formId=${form.id}`, token)).status).toBe(200);
  });

  it('a project without a plan has every module, and no subscription page', async () => {
    const plain: TestProject = await createProject(root);
    const ctx = (await call('get', '/manage/context', plain.token)).body.data;
    expect(ctx.plan).toBeNull();
    expect(ctx.permissions).toContain('reports.view');
    expect((await call('get', '/manage/website', plain.token)).status).toBe(200);
    expect((await call('get', '/manage/subscription', plain.token)).status).toBe(404);
  });

  it('an expired subscription closes the workspace until it is renewed', async () => {
    await withSystem((db) => db.query(`UPDATE projects SET expires_at = '2026-01-05T10:00:00Z' WHERE id = $1`, [p.id]));
    const closed = await call('get', '/manage/context', p.token);
    expect(closed.status).toBe(403);
    expect(closed.body).toMatchObject({ error: { code: 'PROJECT_INACTIVE' }, message: 'The subscription of this project (Basic) expired on 5 Jan 2026. Contact the platform administrator to renew it.' });
    const renewed = await call('post', `/platform/projects/${p.id}/subscription/renew`, root).send({});
    expect(renewed.status).toBe(200);
    expect(Math.abs(new Date(renewed.body.data.expires_at).getTime() - (Date.now() + 365 * DAY))).toBeLessThan(60_000);
    expect((await call('get', '/manage/context', p.token)).status).toBe(200);
  });
});

describe('expiry reminders', () => {
  it('e-mails the administrators at the reminder days, once each, and when it has expired; never without a plan', async () => {
    const { r, adminEmail } = await newProject(basic.id);
    const id = r.body.data.id;
    const end = new Date(Date.now() + 5 * DAY + 3_600_000);
    await withSystem((db) => db.query(`UPDATE projects SET expires_at = $2 WHERE id = $1`, [id, end]));
    /* A project without a plan, expiring too: no reminder. */
    const none = await newProject(null, { expiresAt: new Date(Date.now() + 2 * DAY).toISOString() });
    const toNone = none.adminEmail;

    testOutbox.length = 0;
    await remindSubscriptions();
    const mails = () => testOutbox.filter((m) => m.to === adminEmail);
    /* 30 and 7 days have passed: one e-mail, for the nearest. */
    expect(mails()).toHaveLength(1);
    expect(mails()[0]!.subject).toMatch(/your subscription expires in 6 days$/);
    expect(mails()[0]!.text).toContain('The Basic subscription of');
    await remindSubscriptions();
    expect(mails()).toHaveLength(1);

    await remindSubscriptions(new Date(end.getTime() - 12 * 3_600_000));
    expect(mails()).toHaveLength(2);
    expect(mails()[1]!.subject).toMatch(/expires in 1 day$/);
    await remindSubscriptions(new Date(end.getTime() + 3_600_000));
    expect(mails()).toHaveLength(3);
    expect(mails()[2]!.subject).toMatch(/your subscription has expired$/);
    await remindSubscriptions(new Date(end.getTime() + 2 * 3_600_000));
    expect(mails()).toHaveLength(3);
    expect(testOutbox.filter((m) => m.to === toNone)).toHaveLength(0);

    const sent = (await call('get', `/platform/projects/${id}`, root)).body.data.subscription.reminders as { days_before: number; recipients: number }[];
    /* One entry per e-mail: 30 and 7 days were reached together. */
    expect(sent.map((s) => `${s.days_before}:${s.recipients}`)).toEqual(['0:1', '1:1', '7:1']);
  });
});
