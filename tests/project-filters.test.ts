import { describe, expect, it } from 'vitest';
import { withSystem } from '../src/db/pool';
import { call, createProject, superAdmin, unique, useDatabase } from './helpers/setup';

useDatabase();

describe('platform projects list: status and plan filters', () => {
  it('puts every project in exactly one status, expired being an active project past its expiry', async () => {
    const root = await superAdmin();
    const tag = unique('flt');
    const make = (label: string) => createProject(root, { name: `Filters ${tag} ${label}` });
    const running = await make('running');
    const lapsed = await make('lapsed');
    const off = await make('off');
    const offLapsed = await make('off-lapsed');
    const shelved = await make('shelved');
    const planned = await make('planned');

    for (const [p, status] of [[off, 'INACTIVE'], [offLapsed, 'INACTIVE'], [shelved, 'ARCHIVED']] as const) {
      expect((await call('patch', `/platform/projects/${p.id}`, root).send({ status })).status).toBe(200);
    }
    const plan = await call('post', '/platform/plans', root).send({ name: `Filter plan ${unique()}`, durationDays: 30 });
    expect(plan.status).toBe(201);
    const planId = plan.body.data.id as string;
    await withSystem(async (db) => {
      await db.query(`UPDATE projects SET expires_at = now() - interval '1 day' WHERE id = ANY($1)`, [[lapsed.id, offLapsed.id]]);
      await db.query(`UPDATE projects SET plan_id = $2, plan_started_at = now(), expires_at = now() + interval '30 days' WHERE id = $1`, [planned.id, planId]);
    });

    const listed = async (filters: string) => {
      const r = await call('get', `/platform/projects?search=${encodeURIComponent(tag)}&limit=100${filters}`, root);
      expect(r.status).toBe(200);
      return (r.body.data as { id: string }[]).map((p) => p.id).sort();
    };
    const ids = (...ps: { id: string }[]) => ps.map((p) => p.id).sort();

    expect(await listed('')).toEqual(ids(running, lapsed, off, offLapsed, shelved, planned));
    expect(await listed('&status=ACTIVE')).toEqual(ids(running, planned));
    expect(await listed('&status=EXPIRED')).toEqual(ids(lapsed));
    /* A status set by hand wins over the expiry. */
    expect(await listed('&status=INACTIVE')).toEqual(ids(off, offLapsed));
    expect(await listed('&status=ARCHIVED')).toEqual(ids(shelved));
    /* The dashboard's groups agree: expired, inactive and archived together are "inactive or expired". */
    expect(await listed('&scope=inactive')).toEqual(ids(lapsed, off, offLapsed, shelved));
    expect(await listed('&scope=active')).toEqual(await listed('&status=ACTIVE'));

    expect(await listed(`&planId=${planId}`)).toEqual(ids(planned));
    expect(await listed('&planId=none')).toEqual(ids(running, lapsed, off, offLapsed, shelved));
    expect(await listed(`&planId=${planId}&status=EXPIRED`)).toEqual([]);

    expect((await call('get', '/platform/projects?status=EXPIRING', root)).status).toBe(422);
    expect((await call('get', '/platform/projects?planId=gold', root)).status).toBe(422);
  });
});
