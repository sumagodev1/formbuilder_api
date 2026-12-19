import { describe, expect, it } from 'vitest';
import { withSystem } from '../src/db/pool';
import { BASIC_FIELDS, call, createProject, memberWith, publishedForm, schemaOf, submitAnonymous, superAdmin, unique, useDatabase, type TestProject } from './helpers/setup';

useDatabase();

/*
 * The applications listing, its settings and the exports describe what applicants were asked: the fields of the published
 * versions. What is still being edited in the draft (a new field, a new label) shows once it is published.
 */
let p: TestProject;
const NEW_FIELD = { id: 'n1', key: 'new_dropdown', type: 'select' as const, label: 'New dropdown', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] };
const keysOf = (list: { key: string }[]) => list.map((x) => x.key);
const listing = (formId: string, token = p.token) => call('get', `/manage/applications?formId=${formId}`, token);
const settingsOf = async (formId: string) => (await call('get', `/manage/dashboard-config?formId=${formId}`, p.token)).body.data;

/* Published with the basic fields and one application; then a draft that renames the first field and adds a dropdown. */
async function formWithDraft() {
  p ??= await createProject(await superAdmin());
  const f = await publishedForm(p, schemaOf(BASIC_FIELDS), {}, { slug: unique('unpublished-') });
  await submitAnonymous(p, f.slug, { full_name: 'Asha', email: 'asha@example.test', technology: 'java' });
  const draft = schemaOf([{ ...BASIC_FIELDS[0]!, label: 'Your name' }, ...BASIC_FIELDS.slice(1), NEW_FIELD]);
  expect((await call('put', `/manage/forms/${f.id}/draft`, p.token).send({ schema: draft, revision: 0 })).status).toBe(200);
  return f;
}

describe('fields of an unpublished draft', () => {
  it('are no columns, filters or export columns until the draft is published', async () => {
    const f = await formWithDraft();
    const before = (await listing(f.id)).body;
    expect(before.meta.fields.map((x: { key: string; label: string; current: boolean }) => [x.key, x.label, x.current])).toEqual([
      ['full_name', 'Full name', true],
      ['email', 'Email', true],
      ['technology', 'Technology', true],
    ]);
    expect(keysOf(before.meta.config.columns)).not.toContain('new_dropdown');
    expect(keysOf(before.meta.config.filters)).not.toContain('new_dropdown');
    const settings = await settingsOf(f.id);
    expect(keysOf(settings.fields)).not.toContain('new_dropdown');
    expect(keysOf(settings.projectConfig.columns)).not.toContain('new_dropdown');
    const columns = ['@number', 'new_dropdown'];
    expect((await call('post', '/manage/exports', p.token).send({ formId: f.id, format: 'CSV', columns })).status).toBe(403);

    expect((await call('post', `/manage/forms/${f.id}/publish`, p.token).send({})).status).toBe(200);
    const after = (await listing(f.id)).body;
    expect(after.meta.fields.map((x: { key: string; label: string }) => [x.key, x.label])).toEqual([
      ['full_name', 'Your name'],
      ['email', 'Email'],
      ['technology', 'Technology'],
      ['new_dropdown', 'New dropdown'],
    ]);
    expect(keysOf(after.meta.config.columns)).toContain('new_dropdown');
    expect(keysOf(after.meta.config.filters)).toContain('new_dropdown');
    /* The application of the earlier version stays, without an answer to what it was never asked. */
    expect(after.data).toHaveLength(1);
    expect(after.data[0].values.full_name).toBe('Asha');
    expect(after.data[0].values.new_dropdown || null).toBeNull();
    expect((await call('post', '/manage/exports', p.token).send({ formId: f.id, format: 'CSV', columns })).status).toBe(201);
  });

  it('may be named by settings saved earlier: the listing opens, and the settings can be saved again', async () => {
    const f = await formWithDraft();
    const { projectConfig } = await settingsOf(f.id);
    const saved = {
      ...projectConfig,
      columns: [...projectConfig.columns.filter((c: { key: string }) => c.key !== 'new_dropdown'), { key: 'new_dropdown', visible: true }],
      filters: [{ key: 'new_dropdown', type: 'option' }, { key: 'technology', type: 'option' }],
      sort: { key: 'new_dropdown', dir: 'ASC' },
    };
    await withSystem((db) => db.query(`INSERT INTO dashboard_configurations (project_id, form_id, config) VALUES ($1, $2, $3)`, [p.id, f.id, JSON.stringify(saved)]));

    const list = await listing(f.id);
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(1);
    expect(list.body.meta.config.sort).toEqual({ key: '@updated', dir: 'DESC' });
    const settings = await settingsOf(f.id);
    for (const config of [list.body.meta.config, settings.config, settings.projectConfig]) {
      expect(keysOf(config.columns)).not.toContain('new_dropdown');
      expect(keysOf(config.filters)).toEqual(['technology']);
    }
    /* Published: what was saved applies again. */
    expect((await call('post', `/manage/forms/${f.id}/publish`, p.token).send({})).status).toBe(200);
    expect((await listing(f.id)).body.meta.config.sort.key).toBe('new_dropdown');
    /* And the settings as they are given can be saved back while a field is unpublished. */
    const g = await formWithDraft();
    await withSystem((db) => db.query(`INSERT INTO dashboard_configurations (project_id, form_id, config) VALUES ($1, $2, $3)`, [p.id, g.id, JSON.stringify(saved)]));
    const given = (await settingsOf(g.id)).projectConfig;
    expect((await call('put', '/manage/dashboard-config', p.token).send({ formId: g.id, scope: 'project', config: given })).status).toBe(200);
  });

  it('a field the draft marks sensitive is masked at once, not only when published', async () => {
    const f = await formWithDraft();
    const member = await memberWith(p, ['applications.view']);
    const levelOf = async () => (await listing(f.id, member.token)).body.meta.fields.find((x: { key: string }) => x.key === 'email').level;
    expect(await levelOf()).toBe('view');
    const sensitive = schemaOf(BASIC_FIELDS.map((x) => (x.key === 'email' ? { ...x, flags: { sensitive: true } } : x)));
    expect((await call('put', `/manage/forms/${f.id}/draft`, p.token).send({ schema: sensitive, revision: 1 })).status).toBe(200);
    expect(await levelOf()).toBe('masked');
  });

  it('a form that was never published offers the fields of its draft, to prepare its listing', async () => {
    p ??= await createProject(await superAdmin());
    const c = await call('post', '/manage/forms', p.token).send({ name: unique('Prepared ') });
    const id = c.body.data.id as string;
    expect((await call('put', `/manage/forms/${id}/draft`, p.token).send({ schema: schemaOf(BASIC_FIELDS), revision: c.body.data.draft.revision })).status).toBe(200);
    expect(keysOf((await settingsOf(id)).fields)).toEqual(['full_name', 'email', 'technology']);
  });
});
