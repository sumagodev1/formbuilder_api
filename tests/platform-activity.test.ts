import { describe, expect, it } from 'vitest';
import { pool, withSystem } from '../src/db/pool';
import { hashPassword } from '../src/lib/passwords';
import { call, createProject, PASSWORD, unique, useDatabase } from './helpers/setup';

useDatabase();

/* A Super Admin of its own, so its records can be told from the other tests'. */
async function admin(name = 'Activity Admin') {
  const email = `${unique('act')}@platform.test`;
  await pool.query(`INSERT INTO platform_admins (email, name, password_hash) VALUES ($1, $2, $3)`, [email, name, await hashPassword(PASSWORD)]);
  const r = await call('post', '/platform/auth/login').send({ email, password: PASSWORD });
  expect(r.status).toBe(200);
  return { id: r.body.data.admin.id as string, email, token: r.body.data.token as string };
}

interface Row { action: string; details: Record<string, unknown> | null; target_name: string | null; target_email: string | null; project_name: string | null; admin_name: string | null; plan_before_name: string | null; user_agent: string | null }

describe('platform activity', () => {
  it('names what each record is about, and records only what changed', async () => {
    const me = await admin();
    const list = async (q = '') => {
      const r = await call('get', `/platform/audit?adminId=${me.id}&limit=100${q}`, me.token);
      expect(r.status).toBe(200);
      return r.body.data as Row[];
    };

    /* A failed sign-in counts for the account it was tried on, with why it failed. */
    expect((await call('post', '/platform/auth/login').send({ email: me.email, password: 'Wrong12345' })).status).toBe(401);
    const failed = (await list('&kind=failed'))[0]!;
    expect(failed).toMatchObject({ action: 'platform.login_failed', target_name: 'Activity Admin', target_email: me.email, details: { reason: 'WRONG_PASSWORD' } });

    const p = await createProject(me.token);
    const created = (await list('&kind=projects')).find((r) => r.action === 'project.created')!;
    expect(created.admin_name).toBe('Admin');
    expect(created.project_name).toMatch(/^Project /);

    /* The form sends every field: only the description changed. */
    const detail = (await call('get', `/platform/projects/${p.id}`, me.token)).body.data;
    expect((await call('patch', `/platform/projects/${p.id}`, me.token).send({ name: detail.name, timezone: detail.timezone, slug: detail.slug, description: 'Now described' })).status).toBe(200);
    const updated = (await list('&kind=projects')).find((r) => r.action === 'project.updated')!;
    expect(updated.details?.changed).toEqual(['description']);

    /* Settings sent back unchanged change nothing. */
    const settings = (await call('get', '/public/platform')).body.data;
    expect((await call('put', '/platform/settings', me.token).send({ name: settings.name, tagline: settings.tagline ?? null })).status).toBe(200);
    expect((await list('&kind=settings'))[0]!.details).toEqual({ fields: [] });

    /* An administrator deactivated: named, in the project. */
    const second = await call('post', `/platform/projects/${p.id}/admins`, me.token).send({ name: 'Second Owner', email: `${unique('so')}@example.test`, mode: 'password', password: PASSWORD });
    expect(second.status).toBe(201);
    const admins = (await call('get', `/platform/projects/${p.id}`, me.token)).body.data.admins as { user_id: string; email: string }[];
    const userId = admins.find((a) => a.email.startsWith('so'))!.user_id;
    expect((await call('patch', `/platform/projects/${p.id}/admins/${userId}`, me.token).send({ status: 'INACTIVE' })).status).toBe(200);
    const off = (await list('&kind=project_admins')).find((r) => r.action === 'project.admin_deactivated')!;
    expect(off).toMatchObject({ target_name: 'Second Owner', project_name: created.project_name });

    /* A deleted project keeps its name in the record (only an empty one can be deleted: its administrator goes first). */
    const empty = await createProject(me.token);
    await withSystem(async (db) => {
      await db.query('DELETE FROM membership_roles WHERE project_id = $1', [empty.id]);
      await db.query('DELETE FROM project_memberships WHERE project_id = $1', [empty.id]);
    });
    expect((await call('delete', `/platform/projects/${empty.id}`, me.token)).status).toBe(200);
    const gone = (await list('&kind=projects')).find((r) => r.action === 'project.deleted')!;
    expect(gone.details).toMatchObject({ code: empty.code, name: expect.stringMatching(/^Project /) });
  });

  it('filters by kind, Super Admin, time and text', async () => {
    const a = await admin('Filter One');
    const b = await admin('Filter Two');
    const get = async (token: string, q: string) => {
      const r = await call('get', `/platform/audit?limit=100${q}`, token);
      expect(r.status).toBe(200);
      return r.body as { data: Row[]; meta: { total: number } };
    };
    const mine = await get(a.token, `&adminId=${a.id}`);
    expect(mine.data.length).toBeGreaterThan(0);
    expect(mine.data.every((r) => r.action.startsWith('platform.'))).toBe(true);
    expect(mine.meta.total).toBe(mine.data.length);
    expect((await get(a.token, `&adminId=${b.id}&kind=signins`)).data.map((r) => r.action)).toEqual(['platform.login']);
    expect((await get(a.token, `&adminId=${a.id}&kind=plans`)).data).toEqual([]);
    expect((await get(a.token, `&search=${encodeURIComponent('Filter Two')}&kind=signins`)).data.length).toBeGreaterThan(0);
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString();
    expect((await get(a.token, `&adminId=${a.id}&from=${encodeURIComponent(tomorrow)}`)).data).toEqual([]);
    expect((await get(a.token, `&adminId=${a.id}&to=${encodeURIComponent(tomorrow)}`)).data.length).toBe(mine.data.length);

    expect((await call('get', '/platform/audit?kind=everything', a.token)).status).toBe(422);
    expect((await call('get', '/platform/audit?from=yesterday', a.token)).status).toBe(422);
  });
});
