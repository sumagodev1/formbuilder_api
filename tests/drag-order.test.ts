import { describe, expect, it } from 'vitest';
import { call, createProject, memberWith, superAdmin, useDatabase, type TestProject } from './helpers/setup';

useDatabase();

/* Master data items are put in order by drag and drop: an item goes just before or after another, and the list is renumbered. */
let p: TestProject;
let listId: string;
const ids: Record<string, string> = {};

const order = async () => {
  const r = await call('get', `/manage/masters/${listId}/items?sortBy=sort_order&sortOrder=ASC`, p.token);
  expect(r.status).toBe(200);
  return (r.body.data as { code: string; sort_order: number }[]).map((i) => i.code);
};
const move = (code: string, target: string, place: 'before' | 'after', token = p.token) =>
  call('post', `/manage/masters/${listId}/items/${ids[code]}/move`, token).send({ targetId: ids[target] ?? target, place });

describe('ordering master data items by drag and drop', () => {
  it('moves an item before or after another and renumbers the list', async () => {
    p = await createProject(await superAdmin());
    listId = (await call('post', '/manage/masters', p.token).send({ name: 'Technologies' })).body.data.id;
    await call('post', `/manage/masters/${listId}/items/bulk`, p.token).send({ items: ['a', 'b', 'c', 'd'].map((c) => ({ code: c, label: c.toUpperCase() })) });
    const items = (await call('get', `/manage/masters/${listId}/items`, p.token)).body.data as { id: string; code: string }[];
    for (const i of items) ids[i.code] = i.id;
    expect(await order()).toEqual(['a', 'b', 'c', 'd']);

    expect((await move('d', 'a', 'before')).status).toBe(200);
    expect(await order()).toEqual(['d', 'a', 'b', 'c']);
    expect((await move('a', 'c', 'after')).status).toBe(200);
    expect(await order()).toEqual(['d', 'b', 'c', 'a']);
    const numbers = (await call('get', `/manage/masters/${listId}/items?sortBy=sort_order&sortOrder=ASC`, p.token)).body.data.map((i: { sort_order: number }) => i.sort_order);
    expect(numbers).toEqual([1, 2, 3, 4]);
    /* Onto itself: nothing changes. */
    expect((await move('b', 'b', 'after')).status).toBe(200);
    expect(await order()).toEqual(['d', 'b', 'c', 'a']);
  });

  it('adds new items after the last one once the list has been put in order', async () => {
    await call('post', `/manage/masters/${listId}/items`, p.token).send({ code: 'e', label: 'E' });
    await call('post', `/manage/masters/${listId}/items/bulk`, p.token).send({ items: [{ code: 'f', label: 'F' }, { code: 'aa', label: 'AA' }] });
    expect(await order()).toEqual(['d', 'b', 'c', 'a', 'e', 'f', 'aa']);
    /* A list never put in order keeps sorting new items by label, as before. */
    const other = (await call('post', '/manage/masters', p.token).send({ name: 'Cities' })).body.data.id;
    await call('post', `/manage/masters/${other}/items`, p.token).send({ code: 'pune', label: 'Pune' });
    await call('post', `/manage/masters/${other}/items`, p.token).send({ code: 'agra', label: 'Agra' });
    const cities = (await call('get', `/manage/masters/${other}/items?sortBy=sort_order&sortOrder=ASC`, p.token)).body.data as { code: string; sort_order: number }[];
    expect(cities.map((c) => `${c.code}:${c.sort_order}`)).toEqual(['agra:0', 'pune:0']);
  });

  it('needs masters.edit, and both items in the same list', async () => {
    const viewer = await memberWith(p, ['masters.view']);
    expect((await move('a', 'd', 'before', viewer.token)).status).toBe(403);
    expect((await move('a', '00000000-0000-4000-8000-000000000000', 'before')).status).toBe(404);
    expect((await call('post', `/manage/masters/${listId}/items/${ids.a}/move`, p.token).send({ targetId: ids.d, place: 'middle' })).status).toBe(422);
    expect(await order()).toEqual(['d', 'b', 'c', 'a', 'e', 'f', 'aa']);
  });
});
