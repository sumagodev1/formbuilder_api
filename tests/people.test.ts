import { beforeEach, describe, expect, it } from 'vitest';
import { withSystem } from '../src/db/pool';
import type { FormSchema } from '../src/engine';
import { call, createProject, publishedForm, resetDatabase, schemaOf, submitAnonymous, superAdmin, type TestProject, useDatabase } from './helpers/setup';

useDatabase();
/* Every test counts the people of its own projects: a fresh database each time. */
beforeEach(resetDatabase);

type Fields = FormSchema['pages'][number]['sections'][number]['fields'];
const QUALIFICATION = { type: 'select' as const, label: 'Qualification', options: [{ value: 'grad', label: 'Graduate' }, { value: 'pg', label: 'Post graduate' }] };

/* Project A asks for a City (a choice) and more; project B for a "Current city" (typed): both are City in People. */
const FIELDS_A: Fields = [
  { id: 'a1', key: 'full_name', type: 'text', label: 'Full name', required: true },
  { id: 'a2', key: 'email', type: 'email', label: 'Email', required: true },
  { id: 'a3', key: 'mobile', type: 'phone', label: 'Mobile' },
  { id: 'a4', key: 'city', type: 'select', label: 'City', options: [{ value: 'nsk', label: 'Nashik' }, { value: 'pune', label: 'Pune' }] },
  { id: 'a5', key: 'qualification', ...QUALIFICATION },
  { id: 'a6', key: 'age', type: 'number', label: 'Age' },
  { id: 'a7', key: 'dob', type: 'date', label: 'Date of birth' },
  { id: 'a8', key: 'hostel', type: 'checkbox', label: 'Needs hostel' },
  { id: 'a9', key: 'skills', type: 'checkboxes', label: 'Skills', options: [{ value: 'js', label: 'JavaScript' }, { value: 'py', label: 'Python' }] },
];
const FIELDS_B: Fields = [
  { id: 'b1', key: 'full_name', type: 'text', label: 'Full name', required: true },
  { id: 'b2', key: 'email', type: 'email', label: 'Email', required: true },
  { id: 'b3', key: 'mobile', type: 'phone', label: 'Mobile number' },
  { id: 'b4', key: 'current_city', type: 'text', label: 'Current city' },
  { id: 'b5', key: 'qualification', ...QUALIFICATION },
];

interface World {
  root: string;
  A: TestProject;
  B: TestProject;
  apps: Record<'xa' | 'xb' | 'y' | 'z', string>;
}

/*
 * Asha applies in A and B (her e-mail and mobile written differently): one person. Ravi applies in A; someone with Ravi's
 * e-mail but another mobile applies in B: maybe Ravi, maybe not, so a second person, shown as a possible duplicate.
 */
async function world(): Promise<World> {
  const root = await superAdmin();
  const A = await createProject(root, { name: 'Alpha Admissions' });
  const B = await createProject(root, { name: 'Beta Scholarships' });
  const fa = await publishedForm(A, schemaOf(FIELDS_A));
  const fb = await publishedForm(B, schemaOf(FIELDS_B));
  const xa = await submitAnonymous(A, fa.slug, {
    full_name: 'Asha Patil', email: 'asha@example.test', mobile: '9876543210', city: 'nsk', qualification: 'grad', age: 22, dob: '2001-03-04', hostel: true, skills: ['js', 'py'],
  });
  const xb = await submitAnonymous(B, fb.slug, { full_name: 'Asha Patil', email: 'ASHA@example.test', mobile: '+91 98765 43210', current_city: 'Nashik', qualification: 'pg' });
  const y = await submitAnonymous(A, fa.slug, {
    full_name: 'Ravi Kumar', email: 'ravi@example.test', mobile: '9000000001', city: 'pune', qualification: 'pg', age: 30, dob: '1994-07-01', hostel: false,
  });
  const z = await submitAnonymous(B, fb.slug, { full_name: 'Ravi K', email: 'ravi@example.test', mobile: '9000000002', current_city: 'Mumbai', qualification: 'grad' });
  return { root, A, B, apps: { xa: xa.id, xb: xb.id, y: y.id, z: z.id } };
}

const search = (root: string, body: Record<string, unknown> = {}) => call('post', '/platform/people/search', root).send(body);
const names = (r: { body: { data: { values: { name: string } }[] } }) => r.body.data.map((x) => x.values.name).sort();
const personOf = async (applicationId: string) =>
  (await withSystem((db) => db.query<{ person_id: string }>(`SELECT person_id FROM person_applications WHERE application_id = $1`, [applicationId]))).rows[0]?.person_id;

describe('People: one record per applicant across projects', () => {
  it('links every submission to a person at once, by e-mail or mobile however written, and never merges when unsure', async () => {
    const w = await world();
    /* Linked as soon as the submission answered, without opening People. */
    const [xa, xb, y, z] = await Promise.all([personOf(w.apps.xa), personOf(w.apps.xb), personOf(w.apps.y), personOf(w.apps.z)]);
    expect(xa).toBeTruthy();
    expect(xb).toBe(xa);
    expect(y).not.toBe(z);

    const all = await search(w.root);
    expect(all.status).toBe(200);
    expect(all.body.meta).toMatchObject({ total: 3, counts: { people: 3, applications: 4, projects: 2 }, totals: { people: 3, applications: 4, duplicates: 2 }, pending: 0 });
    const asha = all.body.data.find((r: { values: { name: string } }) => r.values.name === 'Asha Patil');
    expect(asha).toMatchObject({ applications: 2, matched: 2, code: expect.stringMatching(/^P-\d{6}$/) });
    /* The newest application stands for the person, its answers as given; City reads "city" in A and "current_city" in B. */
    expect(asha.values).toMatchObject({ email: 'ASHA@example.test', city: 'Nashik', mobile: '+919876543210' });
    expect(asha.project.name).toBe('Beta Scholarships');

    const perApplication = await search(w.root, { rows: 'applications' });
    expect(perApplication.body.meta.total).toBe(4);
    expect(perApplication.body.data.map((r: { applicationNumber: string }) => r.applicationNumber).every(Boolean)).toBe(true);
  });

  it('fetches the applicants submitted before People existed', async () => {
    const w = await world();
    await withSystem(async (db) => {
      await db.query(`DELETE FROM person_applications`);
      await db.query(`DELETE FROM people`);
    });
    expect((await call('get', '/platform/people/fields', w.root)).body.data.pending).toBe(4);
    const r = await search(w.root);
    expect(r.body.meta).toMatchObject({ total: 3, counts: { applications: 4 }, pending: 0 });
    expect(await personOf(w.apps.xb)).toBe(await personOf(w.apps.xa));
  });

  it('filters by project, quick filters and conditions of every type, with all or any', async () => {
    const w = await world();
    const cond = (field: string, op: string, value?: unknown) => ({ field, op, ...(value === undefined ? {} : { value }) });
    const by = async (body: Record<string, unknown>) => {
      const r = await search(w.root, body);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return names(r);
    };

    expect(await by({ projects: [w.A.id] })).toEqual(['Asha Patil', 'Ravi Kumar']);
    expect(await by({ conditions: [cond('@project', 'is', w.B.id)] })).toEqual(['Asha Patil', 'Ravi K']);
    expect(await by({ conditions: [cond('city', 'equals', 'nashik')] })).toEqual(['Asha Patil']);
    const nashikInA = await search(w.root, { projects: [w.A.id], quick: [cond('city', 'anyOf', ['Nashik', 'Mumbai'])] });
    expect(nashikInA.body.data).toHaveLength(1);
    expect(nashikInA.body.data[0]).toMatchObject({ matched: 1, project: { id: w.A.id } });
    expect(await by({ quick: [cond('city', 'anyOf', ['Nashik', 'Mumbai'])] })).toEqual(['Asha Patil', 'Ravi K']);

    /* A field of the forms is a filter without any set-up: choices, lists, numbers, dates, yes/no. */
    expect(await by({ conditions: [cond('f_qualification', 'is', 'Graduate')] })).toEqual(['Asha Patil', 'Ravi K']);
    expect(await by({ conditions: [cond('f_qualification', 'isNot', 'Graduate')] })).toEqual(['Asha Patil', 'Ravi Kumar']);
    expect(await by({ conditions: [cond('f_skills', 'is', 'Python')] })).toEqual(['Asha Patil']);
    expect(await by({ conditions: [cond('f_age', 'gt', 25)] })).toEqual(['Ravi Kumar']);
    expect(await by({ conditions: [cond('f_age', 'between', [25, 20])] })).toEqual(['Asha Patil']);
    expect(await by({ conditions: [cond('f_dob', 'before', '2000-01-01')] })).toEqual(['Ravi Kumar']);
    expect(await by({ conditions: [cond('f_dob', 'on', '2001-03-04')] })).toEqual(['Asha Patil']);
    expect(await by({ conditions: [cond('f_hostel', 'yes')] })).toEqual(['Asha Patil']);
    expect(await by({ conditions: [cond('f_hostel', 'no')], projects: [w.A.id] })).toEqual(['Ravi Kumar']);
    expect(await by({ conditions: [cond('f_age', 'empty')] })).toEqual(['Asha Patil', 'Ravi K']);
    expect(await by({ conditions: [cond('mobile', 'notEmpty'), cond('name', 'startsWith', 'ravi')] })).toEqual(['Ravi K', 'Ravi Kumar']);
    expect(await by({ conditions: [cond('name', 'notContains', 'ravi')] })).toEqual(['Asha Patil']);
    /* However the mobile number is written. */
    expect(await by({ conditions: [cond('mobile', 'equals', '098765 43210')] })).toEqual(['Asha Patil']);
    expect(await by({ conditions: [cond('f_age', 'gt', 25), cond('city', 'equals', 'Nashik')], match: 'any' })).toEqual(['Asha Patil', 'Ravi Kumar']);
    expect(await by({ conditions: [cond('f_age', 'gt', 25), cond('city', 'equals', 'Nashik')], match: 'all' })).toEqual([]);
    expect(await by({ conditions: [cond('@status', 'is', 'New')] })).toHaveLength(3);
    expect(await by({ search: 'ravi' })).toEqual(['Ravi K', 'Ravi Kumar']);
    expect(await by({ search: '43210' })).toEqual(['Asha Patil']);
    expect(await by({ duplicates: true })).toEqual(['Ravi K', 'Ravi Kumar']);

    const sorted = await search(w.root, { sortBy: 'name', sortOrder: 'ASC', limit: 2 });
    expect(sorted.body.data.map((r: { values: { name: string } }) => r.values.name)).toEqual(['Asha Patil', 'Ravi K']);
    expect(sorted.body.meta).toMatchObject({ page: 1, limit: 2, total: 3, totalPages: 2 });

    /* Wrong conditions are refused, never ignored. */
    const wrong = [
      { conditions: [cond('f_age', 'contains', 'x')] },
      { conditions: [cond('f_age', 'gt', 'many')] },
      { conditions: [cond('f_dob', 'on', '2001-02-30')] },
      { conditions: [cond('f_dob', 'on', '2001-13-01')] },
      { conditions: [cond('nope', 'empty')] },
      { conditions: [cond('city', 'equals')] },
      { sortBy: 'nope' },
    ];
    for (const body of wrong) expect((await search(w.root, body)).status, JSON.stringify(body)).toBe(422);

    const values = await call('get', '/platform/people/fields/city/values', w.root);
    expect(values.body.data).toEqual(expect.arrayContaining([{ value: 'Nashik', label: 'Nashik', count: 2 }, { value: 'Mumbai', label: 'Mumbai', count: 1 }]));
    const skills = await call('get', `/platform/people/fields/f_skills/values?projects=${w.A.id}`, w.root);
    expect(skills.body.data.map((v: { value: string }) => v.value).sort()).toEqual(['JavaScript', 'Python']);
  });

  it('shows a whole profile, and merges, separates and tells apart people only when a Super Admin says so', async () => {
    const w = await world();
    const ashaId = (await personOf(w.apps.xa))!;
    const p = await call('get', `/platform/people/${ashaId}`, w.root);
    expect(p.status).toBe(200);
    expect(p.body.data.person).toMatchObject({ name: 'Asha Patil', email: 'asha@example.test', mobile: '9876543210', projects: 2 });
    expect(p.body.data.applications).toHaveLength(2);
    const inA = p.body.data.applications.find((a: { project: { id: string } }) => a.project.id === w.A.id);
    const answers = Object.fromEntries(inA.pages[0].sections[0].fields.map((f: { label: string; value: string }) => [f.label, f.value]));
    expect(answers).toMatchObject({ 'Full name': 'Asha Patil', City: 'Nashik', Skills: 'JavaScript, Python', 'Needs hostel': 'Yes', Age: '22' });
    expect(inA.history[0]).toMatchObject({ kind: 'SUBMITTED' });
    expect(p.body.data.details).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'city', value: 'Nashik' })]));
    expect(p.body.data.duplicates).toEqual([]);

    const ravi = (await personOf(w.apps.y))!;
    const other = (await personOf(w.apps.z))!;
    const r = await call('get', `/platform/people/${ravi}`, w.root);
    expect(r.body.data.duplicates).toEqual([expect.objectContaining({ id: other, reasons: ['email'] })]);

    const merged = await call('post', `/platform/people/${ravi}/merge`, w.root).send({ personId: other });
    expect(merged.status).toBe(200);
    expect(await personOf(w.apps.z)).toBe(ravi);
    expect((await call('get', `/platform/people/${other}`, w.root)).status).toBe(404);
    expect((await search(w.root)).body.meta.totals).toMatchObject({ people: 2, duplicates: 0 });

    /* Separated again: a new person, known to be someone else. */
    const sep = await call('post', `/platform/people/${ravi}/separate`, w.root).send({ applicationId: w.apps.z });
    expect(sep.status).toBe(200);
    expect(await personOf(w.apps.z)).toBe(sep.body.data.id);
    expect((await search(w.root)).body.meta.totals).toMatchObject({ people: 3, duplicates: 0 });
    expect((await call('post', `/platform/people/${ashaId}/separate`, w.root).send({ applicationId: w.apps.z })).status).toBe(422);

    expect((await call('post', `/platform/people/${ashaId}/distinct`, w.root).send({ personId: ravi })).status).toBe(200);
    expect((await call('post', `/platform/people/${ashaId}/merge`, w.root).send({ personId: ashaId })).status).toBe(422);
  });

  it('leaves out applications in a project’s trash until they are restored', async () => {
    const w = await world();
    expect((await call('delete', `/manage/applications/${w.apps.y}`, w.A.token)).status).toBe(200);
    expect(names(await search(w.root))).toEqual(['Asha Patil', 'Ravi K']);
    expect((await call('post', `/manage/applications/${w.apps.y}/restore`, w.A.token)).status).toBe(200);
    expect(names(await search(w.root))).toEqual(['Asha Patil', 'Ravi K', 'Ravi Kumar']);
  });

  it('exports only the matching people, in the chosen columns', async () => {
    const w = await world();
    const r = await call('post', '/platform/people/export', w.root).send({
      format: 'CSV',
      columns: ['@code', 'name', 'city', '@project', 'f_hostel'],
      conditions: [{ field: 'city', op: 'equals', value: 'Nashik' }],
      rows: 'applications',
    });
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toContain('text/csv');
    const lines = r.text.replace(/^\uFEFF/, '').trim().split(/\r?\n/);
    expect(lines[0]).toBe('Person ID,Full name,City,Project,Needs hostel');
    expect(lines.slice(1).sort()).toEqual([expect.stringMatching(/^P-\d{6},Asha Patil,Nashik,Alpha Admissions,Yes$/), expect.stringMatching(/^P-\d{6},Asha Patil,Nashik,Beta Scholarships,$/)].sort());
    const xlsx = await call('post', '/platform/people/export', w.root).send({ format: 'XLSX', columns: ['name'] });
    expect(xlsx.status).toBe(200);
    expect(xlsx.headers['content-type']).toContain('spreadsheetml');
    expect((await call('post', '/platform/people/export', w.root).send({ format: 'CSV', columns: [] })).status).toBe(422);
    /* Each export is in the platform activity, under People. */
    const log = await call('get', '/platform/audit?kind=people&limit=100', w.root);
    expect(log.status).toBe(200);
    const exported = (log.body.data as { action: string; details: { format: string; rows: number } }[]).filter((l) => l.action === 'people.exported');
    expect(exported.map((l) => [l.details.format, l.details.rows]).sort()).toEqual([['CSV', 2], ['XLSX', expect.any(Number)]].sort());
    expect((log.body.data as { action: string }[]).every((l) => l.action.startsWith('people.') || l.action === 'document.opened')).toBe(true);
  });

  it('lets People settings decide the filters, quick filters and columns', async () => {
    const w = await world();
    const s = await call('get', '/platform/people/settings', w.root);
    expect(s.status).toBe(200);
    expect(s.body.data.saved).toBe(false);
    const city = s.body.data.fields.find((f: { id: string }) => f.id === 'city');
    expect(city).toMatchObject({ core: 'city', quick: true, column: true });
    expect(city.sources.sort()).toEqual(['city', 'current_city']);
    expect(s.body.data.formFields.find((f: { key: string }) => f.key === 'qualification').projects).toHaveLength(2);

    type F = { id: string; label: string; type: string; sources: string[]; filter: boolean; quick: boolean; column: boolean };
    const base: F[] = s.body.data.fields;
    const put = (fields: F[], autoFields = true) => call('put', '/platform/people/settings', w.root).send({ autoFields, fields });
    /* Qualification becomes "Education", a quick filter and a column; Age stops being a filter. */
    const fields = base
      .filter((f) => f.id !== 'f_qualification')
      .map((f) => (f.id === 'f_age' ? { ...f, filter: false } : f))
      .concat({ id: 'education', label: 'Education', type: 'choice', sources: ['qualification'], filter: true, quick: true, column: true });
    const saved = await put(fields);
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.data.saved).toBe(true);
    const f = await call('get', '/platform/people/fields', w.root);
    expect(f.body.data.fields.find((x: { id: string }) => x.id === 'education')).toMatchObject({ quick: true, column: true, type: 'choice' });
    const edu = await search(w.root, { quick: [{ field: 'education', op: 'anyOf', value: ['Graduate'] }] });
    expect(edu.status, JSON.stringify(edu.body)).toBe(200);
    expect(names(edu)).toEqual(['Asha Patil', 'Ravi K']);
    expect((await search(w.root, { conditions: [{ field: 'f_age', op: 'gt', value: 1 }] })).status).toBe(422);
    const row = (await search(w.root)).body.data[0];
    expect(Object.keys(row.values)).toEqual(expect.arrayContaining(['name', 'education']));

    const refused: [F[], string][] = [
      [fields.filter((x) => x.id !== 'state'), 'a core field removed'],
      [fields.map((x) => (x.id === 'education' ? { ...x, sources: ['qualification', 'city'] } : x)), 'a form field used twice'],
      [fields.map((x) => (x.id === 'education' ? { ...x, sources: ['nope'] } : x)), 'a form field that does not exist'],
      [fields.map((x) => (x.id === 'email' ? { ...x, type: 'choice' } : x)), 'the e-mail as a choice'],
      [fields.map((x) => (x.id === 'education' ? { ...x, label: 'City' } : x)), 'two fields called City'],
    ];
    for (const [body, why] of refused) expect((await put(body)).status, why).toBe(422);

    const reset = await call('post', '/platform/people/settings/reset', w.root);
    expect(reset.body.data.saved).toBe(false);
    expect(reset.body.data.fields.some((x: { id: string }) => x.id === 'f_qualification')).toBe(true);
  });

  it('keeps saved views that every Super Admin can apply, change and delete', async () => {
    const w = await world();
    const state = { projects: [w.A.id], conditions: [{ field: 'city', op: 'equals', value: 'Nashik' }], match: 'all', columns: ['name', 'city'], sortBy: 'name', sortOrder: 'ASC' };
    const v = await call('post', '/platform/people/views', w.root).send({ name: 'Nashik applicants', state });
    expect(v.status, JSON.stringify(v.body)).toBe(201);
    expect(v.body.data).toMatchObject({ name: 'Nashik applicants', createdBy: 'Root', state: { projects: [w.A.id] } });
    expect((await call('post', '/platform/people/views', w.root).send({ name: 'NASHIK applicants', state })).status).toBe(409);
    expect((await call('post', '/platform/people/views', w.root).send({ name: 'Broken', state: { conditions: [{ field: 'nope', op: 'empty' }] } })).status).toBe(422);

    const other = await superAdmin();
    const list = await call('get', '/platform/people/views', other);
    expect(list.body.data.map((x: { name: string }) => x.name)).toEqual(['Nashik applicants']);
    const applied = await search(other, list.body.data[0].state);
    expect(names(applied)).toEqual(['Asha Patil']);

    const changed = await call('put', `/platform/people/views/${v.body.data.id}`, other).send({ name: 'Nashik (Alpha)', description: 'From Alpha only', state });
    expect(changed.status).toBe(200);
    expect(changed.body.data).toMatchObject({ name: 'Nashik (Alpha)', description: 'From Alpha only', updatedBy: 'Root' });
    expect((await call('delete', `/platform/people/views/${v.body.data.id}`, w.root)).status).toBe(200);
    expect((await call('delete', `/platform/people/views/${v.body.data.id}`, w.root)).status).toBe(404);
  });

  it('is for Super Admins only', async () => {
    const w = await world();
    const ashaId = (await personOf(w.apps.xa))!;
    for (const [method, path] of [
      ['post', '/platform/people/search'],
      ['get', '/platform/people/fields'],
      ['get', `/platform/people/${ashaId}`],
      ['get', '/platform/people/settings'],
      ['post', '/platform/people/export'],
    ] as const) {
      expect((await call(method, path)).status, path).toBe(401);
      expect((await call(method, path, w.A.token)).status, path).toBe(401);
    }
  });
});
