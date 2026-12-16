import { describe, expect, it } from 'vitest';
import { withSystem } from '../src/db/pool';
import { createProject as insertProject } from '../src/identity/projects';
import { call, createProject, superAdmin, unique, useDatabase } from './helpers/setup';

useDatabase();

/* Project codes are generated (PRJ-0001, PRJ-0002, …): never typed, never changed, never given twice. */
const number = (code: string) => {
  expect(code).toMatch(/^PRJ-\d{4,}$/);
  return Number(code.slice(4));
};
const post = (root: string, extra: Record<string, unknown> = {}) =>
  call('post', '/platform/projects', root).send({ name: `Coded ${unique()}`, admin: { name: 'Owner', email: `${unique('own')}@example.test` }, ...extra });
/* A project committed straight in the database, without an administrator (so it can be deleted). */
const bare = (slug: string) => withSystem((db) => insertProject(db, { name: `Bare ${slug}`, slug, timezone: 'Asia/Kolkata' }, null));

describe('project codes', () => {
  it('numbers new projects after the highest PRJ- code already there, one after another, ignoring a code sent', async () => {
    const root = await superAdmin();
    /* Projects from before codes were generated keep their codes; a typed PRJ- code is counted. */
    await withSystem(async (db) => {
      await db.query(`INSERT INTO projects (code, name, slug) VALUES ('PRJ-0041', 'Typed', 'typed-prj'), ('NMC', 'Typed NMC', 'typed-nmc')`);
    });
    const a = await createProject(root);
    const b = await createProject(root);
    expect([a.code, b.code]).toEqual(['PRJ-0042', 'PRJ-0043']);

    const sent = await post(root, { code: 'MYCODE' });
    expect(sent.status).toBe(201);
    expect(sent.body.data.code).toBe('PRJ-0044');
  });

  it('gives projects created at the same time different, consecutive codes', async () => {
    const root = await superAdmin();
    const first = number((await post(root)).body.data.code);
    const results = await Promise.all(Array.from({ length: 6 }, () => post(root)));
    expect(results.map((r) => r.status)).toEqual(Array(6).fill(201));
    const numbers = results.map((r) => number(r.body.data.code)).sort((x, y) => x - y);
    expect(numbers).toEqual([1, 2, 3, 4, 5, 6].map((i) => first + i));
  });

  it('gives a failed creation its number back, never reuses a deleted project code and skips a taken one', async () => {
    const root = await superAdmin();
    const last = number((await post(root)).body.data.code);

    /* Rolled back after the code was taken: the next project gets that number. */
    await expect(
      withSystem(async (db) => {
        await insertProject(db, { name: 'Rolled back', slug: unique('rolled'), timezone: 'Asia/Kolkata' }, null);
        throw new Error('stop');
      }),
    ).rejects.toThrow('stop');
    const empty = await bare(unique('empty'));
    expect(number(empty.code)).toBe(last + 1);

    /* Deleted: its code stays with it. */
    expect((await call('delete', `/platform/projects/${empty.id}`, root)).status).toBe(200);
    expect(number((await post(root)).body.data.code)).toBe(last + 2);

    /* A code that is already there is skipped. */
    await withSystem(async (db) => {
      await db.query(`INSERT INTO projects (code, name, slug) VALUES ($1, 'Taken', $2)`, [`PRJ-${String(last + 3).padStart(4, '0')}`, unique('taken')]);
    });
    expect(number((await post(root)).body.data.code)).toBe(last + 4);
  });

  it('cannot be changed, and the project list and the project show it', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    const changed = await call('patch', `/platform/projects/${p.id}`, root).send({ code: 'PRJ-9999' });
    expect(changed.status).toBe(422);
    expect(changed.body.error.details).toEqual([{ field: 'body.code', message: 'Unknown field' }]);

    const detail = await call('get', `/platform/projects/${p.id}`, root);
    expect(detail.body.data.code).toBe(p.code);
    const list = await call('get', `/platform/projects?search=${p.code}`, root);
    expect(list.body.data.map((x: { id: string; code: string }) => [x.id, x.code])).toEqual([[p.id, p.code]]);
  });
});
