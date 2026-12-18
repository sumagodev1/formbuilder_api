import { afterAll, describe, expect, it } from 'vitest';
import { env } from '../src/config/env';
import { withSystem } from '../src/db/pool';
import { remindSubscriptions } from '../src/subscriptions/reminders';
import { BASIC_FIELDS, call, createProject, publishedForm, schemaOf, submitAnonymous, superAdmin, unique, useDatabase, type TestProject } from './helpers/setup';

useDatabase();

/*
 * SUBSCRIPTIONS_ENABLED off (the default outside the tests): a project's plan, expiry and limits are kept but nothing
 * applies them: the project never expires, has every module and no limit, and the console is told to show no plans.
 */
const switchSubscriptions = (on: boolean) => {
  (env as { SUBSCRIPTIONS_ENABLED: boolean }).SUBSCRIPTIONS_ENABLED = on;
};
afterAll(() => switchSubscriptions(true));

let root: string;
let p: TestProject;
let form: { id: string; slug: string };
let planId: string;
const answers = { full_name: 'Asha Patil', email: 'asha@example.test', technology: 'java' };
const addMember = async () => {
  const role = ((await call('get', '/manage/roles', p.token)).body.data as { id: string; system_key: string | null }[]).find((r) => r.system_key === 'project_admin')!.id;
  return call('post', '/manage/members', p.token).send({ name: 'Team Member', email: `${unique('m')}@example.test`, mode: 'password', password: 'Temporary123', roleIds: [role] });
};

describe('subscriptions switched off', () => {
  it('setup: an expired project on a small plan (1 user, 1 form, 1 submission, no website or reports)', async () => {
    switchSubscriptions(true);
    root = await superAdmin();
    const plan = await call('post', '/platform/plans', root).send({ name: 'Tiny', maxUsers: 1, maxForms: 1, maxSubmissions: 1, features: { website: false, reports: false } });
    expect(plan.status).toBe(201);
    planId = plan.body.data.id;
    p = await createProject(root);
    form = await publishedForm(p, schemaOf(BASIC_FIELDS));
    await withSystem((db) => db.query(`UPDATE projects SET plan_id = $2, plan_started_at = now() - interval '40 days', expires_at = now() - interval '1 day' WHERE id = $1`, [p.id, plan.body.data.id]));
    /* On: the project is closed. */
    expect((await call('get', '/manage/context', p.token)).body.error.code).toBe('PROJECT_INACTIVE');
    expect((await call('get', `/public/p/${p.slug}/${form.slug}`)).status).toBe(404);
  });

  it('the console is told; the project counts as active, never expired or expiring', async () => {
    switchSubscriptions(false);
    expect((await call('get', '/platform/auth/me', root)).body.data.subscriptions).toBe(false);
    const dash = (await call('get', '/platform/dashboard', root)).body.data;
    expect(Number(dash.totals.expiring_30d)).toBe(0);
    expect(Number(dash.totals.inactive_projects)).toBe(0);
    expect(Number(dash.totals.active_projects)).toBe(Number(dash.totals.projects));
    expect(dash.topProjects.find((x: { id: string }) => x.id === p.id).expired).toBe(false);
    expect((await call('get', '/platform/projects?status=EXPIRED', root)).body.meta.total).toBe(0);
    expect((await call('get', '/platform/projects?scope=active', root)).body.data.map((x: { id: string }) => x.id)).toContain(p.id);
    const detail = (await call('get', `/platform/projects/${p.id}`, root)).body.data;
    expect(detail.expired).toBe(false);
    expect(detail.subscription.expired).toBe(false);
    expect((await call('get', `/platform/plans/${planId}`, root)).body.data.projectList.find((x: { id: string }) => x.id === p.id).expired).toBe(false);
  });

  it('the workspace opens with every module and no limit', async () => {
    const ctx = await call('get', '/manage/context', p.token);
    expect(ctx.status).toBe(200);
    expect(ctx.body.data.plan).toBeNull();
    expect(ctx.body.data.permissions).toContain('reports.view');
    expect((await call('get', '/manage/website', p.token)).status).toBe(200);
    expect((await call('get', '/manage/subscription', p.token)).status).toBe(404);
    expect((await call('post', '/manage/forms', p.token).send({ name: 'Second form' })).status).toBe(201);
    expect((await addMember()).status).toBe(201);
    /* Signing in lists the project again. */
    const login = await call('post', '/manage/auth/login').send({ email: p.adminEmail, password: 'Secret12345' });
    expect(login.body.data.projects.map((x: { id: string }) => x.id)).toContain(p.id);
  });

  it('the public form stays open and takes more than the plan’s submissions; no expiry e-mails', async () => {
    expect((await call('get', `/public/p/${p.slug}/${form.slug}`)).status).toBe(200);
    await submitAnonymous(p, form.slug, answers);
    await submitAnonymous(p, form.slug, { ...answers, email: 'ravi@example.test' });
    expect((await call('get', `/public/site/${p.slug}`)).status).toBe(200);
    expect(await remindSubscriptions()).toBe(0);
  });

  it('switched on again, the stored plan and expiry apply as before', async () => {
    switchSubscriptions(true);
    expect((await call('get', '/platform/auth/me', root)).body.data.subscriptions).toBe(true);
    expect((await call('get', '/manage/context', p.token)).body.error.code).toBe('PROJECT_INACTIVE');
    const detail = (await call('get', `/platform/projects/${p.id}`, root)).body.data;
    expect(detail.expired).toBe(true);
    expect(detail.subscription.expired).toBe(true);
    expect((await call('get', `/platform/plans/${planId}`, root)).body.data.projectList.find((x: { id: string }) => x.id === p.id).expired).toBe(true);
  });
});
