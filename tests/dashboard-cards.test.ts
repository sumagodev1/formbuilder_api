import { describe, expect, it } from 'vitest';
import { withSystem } from '../src/db/pool';
import { anonymousApplication, BASIC_FIELDS, call, createProject, publishedForm, schemaOf, superAdmin, unique, useDatabase } from './helpers/setup';

useDatabase();

/* A dashboard card opens a list: that list holds exactly what the card counted. */
describe('dashboard cards open the records they count', () => {
  it('platform: each group of projects on the dashboard lists the same projects', async () => {
    const root = await superAdmin();
    const running = await createProject(root);
    const off = await createProject(root);
    expect((await call('patch', `/platform/projects/${off.id}`, root).send({ status: 'INACTIVE' })).status).toBe(200);
    const lapsed = await createProject(root);
    await withSystem((db) => db.query(`UPDATE projects SET expires_at = now() - interval '1 day' WHERE id = $1`, [lapsed.id]));
    const plan = await call('post', '/platform/plans', root).send({ name: `Short ${unique()}`, durationDays: 10 });
    expect(plan.status).toBe(201);
    const soon = await call('post', '/platform/projects', root).send({ name: `Soon ${unique()}`, planId: plan.body.data.id, admin: { name: 'Owner', email: `${unique('o')}@example.test` } });
    expect(soon.status).toBe(201);

    const totals = (await call('get', '/platform/dashboard', root)).body.data.totals;
    const listed = async (scope: string) => {
      const r = await call('get', `/platform/projects?scope=${scope}&limit=100`, root);
      expect(r.status).toBe(200);
      return { total: r.body.meta.total as number, ids: (r.body.data as { id: string }[]).map((p) => p.id) };
    };
    const active = await listed('active');
    const inactive = await listed('inactive');
    const expiring = await listed('expiring');
    expect(active.total).toBe(totals.active_projects);
    expect(inactive.total).toBe(totals.inactive_projects);
    expect(expiring.total).toBe(totals.expiring_30d);

    expect(active.ids).toEqual(expect.arrayContaining([running.id, soon.body.data.id]));
    expect(active.ids).not.toContain(off.id);
    expect(active.ids).not.toContain(lapsed.id);
    expect(inactive.ids).toEqual(expect.arrayContaining([off.id, lapsed.id]));
    expect(inactive.ids).not.toContain(running.id);
    expect(expiring.ids).toContain(soon.body.data.id);
    expect(expiring.ids).not.toContain(running.id);

    expect((await call('get', '/platform/projects?scope=everything', root)).status).toBe(422);
  });

  it('platform: forms not yet published count as draft forms, apart from the published ones', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    const before = (await call('get', '/platform/dashboard', root)).body.data.totals;
    const draft = await call('post', '/manage/forms', p.token).send({ name: unique('Draft '), authMode: 'ANONYMOUS' });
    expect(draft.status).toBe(201);
    await publishedForm(p, schemaOf(BASIC_FIELDS));
    const after = (await call('get', '/platform/dashboard', root)).body.data.totals;
    expect(after.draft_forms).toBe(before.draft_forms + 1);
    expect(after.published_forms).toBe(before.published_forms + 1);
  });

  it('workspace: "inactive for 48 hours" lists the drafts it counted, to the moment', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    const f = await publishedForm(p, schemaOf(BASIC_FIELDS));
    const idle = await anonymousApplication(p, f.slug);
    await anonymousApplication(p, f.slug);
    /* Idle 3 days, and one idle 30 hours: within the same day as "48 hours ago" would not tell them apart. */
    const recent = await anonymousApplication(p, f.slug);
    await withSystem(async (db) => {
      await db.query(`UPDATE applications SET last_activity_at = now() - interval '3 days' WHERE id = $1`, [idle.id]);
      await db.query(`UPDATE applications SET last_activity_at = now() - interval '30 hours' WHERE id = $1`, [recent.id]);
    });

    const progress = await call('get', `/manage/progress?formId=${f.id}`, p.token);
    expect(progress.body.data.buckets.inactive_48h).toBe(1);

    const since = new Date(Date.now() - 48 * 3_600_000).toISOString();
    const filters = encodeURIComponent(JSON.stringify([{ key: '@updated', op: 'lte', value: since }]));
    const r = await call('get', `/manage/applications?formId=${f.id}&stage=DRAFT&filters=${filters}`, p.token);
    expect(r.status).toBe(200);
    expect((r.body.data as { id: string }[]).map((a) => a.id)).toEqual([idle.id]);
  });
});
