import { describe, expect, it } from 'vitest';
import { withSystem } from '../src/db/pool';
import { call, createProject, publishedForm, schemaOf, submitAnonymous, superAdmin, useDatabase, type TestProject } from './helpers/setup';

useDatabase();

/* The filters of the applications listing: chosen per form, each with the type its field offers (dropdown, text box...). */
let p: TestProject;
let formId: string;
const ids: Record<string, string> = {};

const schema = schemaOf([
  { id: 'a', key: 'full_name', type: 'text', label: 'Full name', required: true },
  {
    id: 'b',
    key: 'tech',
    type: 'select',
    label: 'Technology',
    required: true,
    options: [
      { value: 'java', label: 'Java' },
      { value: 'python', label: 'Python' },
      { value: 'go', label: 'Go' },
    ],
  },
  { id: 'c', key: 'employer', type: 'text', label: 'Employer' },
  { id: 'd', key: 'joined', type: 'date', label: 'Joined' },
]);

const names = (rows: { values: Record<string, string> }[]) => rows.map((r) => r.values.full_name).sort();
const listWith = async (filters: unknown[]) => {
  const r = await call('get', `/manage/applications?formId=${formId}&filters=${encodeURIComponent(JSON.stringify(filters))}`, p.token);
  expect(r.status).toBe(200);
  return names(r.body.data);
};
const saveFilters = async (filters: unknown[]) => {
  const current = (await call('get', `/manage/dashboard-config?formId=${formId}`, p.token)).body.data;
  return call('put', '/manage/dashboard-config', p.token).send({ formId, scope: 'project', config: { ...current.projectConfig, filters } });
};

describe('configurable filters of the applications listing', () => {
  it('saves the fields to filter by, each with a type its field offers, in the order chosen', async () => {
    const root = await superAdmin();
    p = await createProject(root);
    formId = (await publishedForm(p, schema, {}, { slug: 'filters-form' })).id;
    for (const [name, tech, employer, joined] of [
      ['Asha', 'java', 'Acme Corp', '2026-01-10'],
      ['Ravi', 'python', '', '2026-03-05'],
      ['Meera', 'go', 'Acme Labs', ''],
    ] as const) {
      await submitAnonymous(p, 'filters-form', { full_name: name, tech, ...(employer ? { employer } : {}), ...(joined ? { joined } : {}) });
    }
    const rows = (await call('get', `/manage/applications?formId=${formId}`, p.token)).body.data as { id: string; values: Record<string, string> }[];
    for (const r of rows) ids[r.values.full_name!] = r.id;

    const filters = [
      { key: 'employer', type: 'option' },
      { key: 'tech', type: 'multi' },
      { key: 'full_name', type: 'text' },
      { key: 'joined', type: 'date' },
      { key: 'employer_unused', type: 'text' },
    ];
    expect((await saveFilters(filters)).status).toBe(422);
    const r = await saveFilters(filters.slice(0, 4).concat([{ key: '@submitted', type: 'date' }, { key: '@review', type: 'multi' }]));
    expect(r.status).toBe(200);
    const after = (await call('get', `/manage/dashboard-config?formId=${formId}`, p.token)).body.data;
    expect(after.config.filters.map((f: { key: string; type: string }) => `${f.key}:${f.type}`)).toEqual(['employer:option', 'tech:multi', 'full_name:text', 'joined:date', '@submitted:date', '@review:multi']);
    /* The listing gets the same configuration. */
    const list = await call('get', `/manage/applications?formId=${formId}`, p.token);
    expect(list.body.meta.config.filters).toEqual(after.config.filters);
  });

  it('refuses a type the field does not offer, and the same field twice', async () => {
    const asText = await saveFilters([{ key: 'tech', type: 'text' }]);
    expect(asText.status).toBe(422);
    expect(asText.body.error.details).toEqual([{ field: 'body.config.filters', message: 'Technology cannot have a "Text box (contains)" filter' }]);
    const dateAsRange = await saveFilters([{ key: '@submitted', type: 'range' }]);
    expect(dateAsRange.body.error.details[0].message).toBe('Submitted cannot have a "Number range (from – to)" filter');
    const twice = await saveFilters([{ key: 'full_name', type: 'text' }, { key: 'full_name', type: 'option' }]);
    expect(twice.body.error.details[0].message).toBe('Full name has more than one filter');
    const unknownType = await saveFilters([{ key: 'full_name', type: 'slider' }]);
    expect(unknownType.status).toBe(422);
  });

  it('filters by several values, by text, and by answered or not', async () => {
    expect(await listWith([{ key: 'tech', op: 'in', value: ['java', 'go'] }])).toEqual(['Asha', 'Meera']);
    expect(await listWith([{ key: 'employer', op: 'contains', value: 'acme' }])).toEqual(['Asha', 'Meera']);
    expect(await listWith([{ key: 'employer', op: 'eq', value: 'Acme Labs' }])).toEqual(['Meera']);
    expect(await listWith([{ key: 'employer', op: 'notEmpty' }])).toEqual(['Asha', 'Meera']);
    expect(await listWith([{ key: 'employer', op: 'empty' }])).toEqual(['Ravi']);
    expect(await listWith([{ key: 'tech', op: 'in', value: ['java', 'python'] }, { key: 'employer', op: 'notEmpty' }])).toEqual(['Asha']);
  });

  it('a dropdown offers the values received, and the review statuses in use', async () => {
    const employers = (await call('get', `/manage/reports/group?formId=${formId}&key=employer`, p.token)).body.data.data as { value: string | null; count: number }[];
    expect(employers.map((e) => e.value).sort()).toEqual(['Acme Corp', 'Acme Labs', null].sort());
    await call('post', `/manage/applications/${ids.Asha}/status`, p.token).send({ reviewStatus: 'Shortlisted' });
    const review = await call('get', `/manage/reports/group?formId=${formId}&key=@review`, p.token);
    expect(review.status).toBe(200);
    expect(review.body.data.field.label).toBe('Review status');
    expect(review.body.data.data).toEqual(expect.arrayContaining([{ value: 'Shortlisted', label: 'Shortlisted', count: 1 }, { value: null, label: 'New', count: 2 }]));
    expect(await listWith([{ key: '@review', op: 'in', value: ['Shortlisted'] }])).toEqual(['Asha']);
  });

  it('a date range includes its last day, in the time zone of the form', async () => {
    /* 30 Nov 20:00 UTC is 1 Dec 01:30 in India (the form's time zone). */
    await withSystem((db) => db.query(`UPDATE applications SET submitted_at = '2026-11-30T20:00:00Z' WHERE id = $1`, [ids.Asha]));
    expect(await listWith([{ key: '@submitted', op: 'gte', value: '2026-12-01' }, { key: '@submitted', op: 'lte', value: '2026-12-01' }])).toEqual(['Asha']);
    expect(await listWith([{ key: '@submitted', op: 'lte', value: '2026-11-30' }])).toEqual([]);
    /* A date answer: from and to the same day keeps that day. */
    expect(await listWith([{ key: 'joined', op: 'gte', value: '2026-01-10' }, { key: 'joined', op: 'lte', value: '2026-01-10' }])).toEqual(['Asha']);
    expect(await listWith([{ key: 'joined', op: 'gte', value: '2026-02-01' }])).toEqual(['Ravi']);
  });
});
