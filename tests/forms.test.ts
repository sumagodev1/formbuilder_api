import { describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool';
import { utcToZoned } from '../src/lib/dates';
import { anonymousApplication, BASIC_FIELDS, call, createProject, publishedForm, schemaOf, submitAnonymous, superAdmin, useDatabase, type TestProject } from './helpers/setup';

useDatabase();

let root: string;
let p: TestProject;

const local = (ms: number) => utcToZoned(new Date(Date.now() + ms), 'Asia/Kolkata');
const HOUR = 3_600_000;

describe('builder and versions', () => {
  it('saves drafts optimistically and refuses a save based on an older revision', async () => {
    root = await superAdmin();
    p = await createProject(root, { slug: 'internshipprogram' });
    const c = await call('post', '/manage/forms', p.token).send({ name: 'Internship 2026' });
    expect(c.status).toBe(201);
    expect(c.body.data.slug).toBe('internship-2026');
    const id = c.body.data.id;
    const rev = c.body.data.draft.revision;
    const first = await call('put', `/manage/forms/${id}/draft`, p.token).send({ schema: schemaOf(BASIC_FIELDS), revision: rev });
    expect(first.status).toBe(200);
    const stale = await call('put', `/manage/forms/${id}/draft`, p.token).send({ schema: schemaOf(BASIC_FIELDS), revision: rev });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('STALE_REVISION');
  });

  it('cannot publish an incomplete or broken schema; unknown properties are refused at save', async () => {
    const c = await call('post', '/manage/forms', p.token).send({ name: 'Broken' });
    const id = c.body.data.id;
    const unknownProp = await call('put', `/manage/forms/${id}/draft`, p.token).send({ schema: { ...schemaOf(BASIC_FIELDS), script: 'alert(1)' }, revision: 1 });
    expect(unknownProp.status).toBe(422);
    const broken = schemaOf([...BASIC_FIELDS, { id: 'x', key: 'x', type: 'text', label: 'X', visibleWhen: { field: 'nope', op: 'eq', value: 1 } }]);
    const saved = await call('put', `/manage/forms/${id}/draft`, p.token).send({ schema: broken, revision: 1 });
    expect(saved.status).toBe(200);
    expect(saved.body.data.issues.length).toBeGreaterThan(0);
    const pub = await call('post', `/manage/forms/${id}/publish`, p.token).send({});
    expect(pub.status).toBe(422);
    expect(pub.body.error.info.issues[0].message).toMatch(/unknown field "nope"/);
  });

  it('published versions are immutable; new applicants get the new version, old ones keep theirs', async () => {
    const f = await publishedForm(p, schemaOf(BASIC_FIELDS), {}, { name: 'Versioned', slug: 'versioned' });
    const old = await submitAnonymous(p, f.slug, { full_name: 'Asha Rao', email: 'asha@example.test', technology: 'java' });
    const draftOfOld = await anonymousApplication(p, f.slug);
    await draftOfOld.save({ full_name: 'Ravi Kumar' }, draftOfOld.revision);

    /* The database itself refuses to change a published version. */
    await expect(pool.query(`SET app.rls_bypass = 'on'; UPDATE form_versions SET schema = '{}' WHERE form_id = '${f.id}' AND status = 'PUBLISHED'`)).rejects.toThrow(/immutable/);
    await pool.query(`RESET app.rls_bypass`);

    /* v2: a new mandatory field, the option renamed. */
    const v2 = schemaOf([
      ...BASIC_FIELDS.map((x) => (x.key === 'technology' ? { ...x, options: [{ value: 'java', label: 'Java (JVM)' }, { value: 'python', label: 'Python' }] } : x)),
      { id: 'f9', key: 'college', type: 'text', label: 'College', required: true },
    ]);
    await call('put', `/manage/forms/${f.id}/draft`, p.token).send({ schema: v2, revision: 0 });
    expect((await call('post', `/manage/forms/${f.id}/publish`, p.token).send({})).status).toBe(200);

    /* The submitted application stays valid and keeps its label; the old draft stays on v1 and can be submitted. */
    const list = await call('get', `/manage/applications?formId=${f.id}&stage=SUBMITTED`, p.token);
    const row = list.body.data.find((r: { number: string }) => r.number === old.number);
    expect(row.versionNo).toBe(1);
    expect(row.values.technology).toBe('Java');
    const g = await draftOfOld.get();
    expect(g.body.data.application.versionNo).toBe(1);
    await draftOfOld.save({ email: 'ravi@example.test', technology: 'python' }, g.body.data.application.revision);
    expect((await draftOfOld.submit()).status).toBe(200);

    /* A new applicant gets v2 and must answer the new field. */
    const fresh = await anonymousApplication(p, f.slug);
    const gv = await fresh.get();
    expect(gv.body.data.application.versionNo).toBe(2);
    await fresh.save({ full_name: 'Meera Joshi', email: 'meera@example.test', technology: 'java' }, fresh.revision);
    const incomplete = await fresh.submit();
    expect(incomplete.status).toBe(422);
    expect(incomplete.body.error.details.map((d: { field: string }) => d.field)).toContain('answers.college');

    const versions = await call('get', `/manage/forms/${f.id}/versions`, p.token);
    expect(versions.body.data.map((v: { version_no: number; status: string }) => `${v.version_no}:${v.status}`)).toEqual(['2:PUBLISHED', '1:SUPERSEDED']);
  });

  it('rolls back by publishing an earlier version again as a new version', async () => {
    const f = await publishedForm(p, schemaOf(BASIC_FIELDS), {}, { name: 'Rollback', slug: 'rollback' });
    await call('put', `/manage/forms/${f.id}/draft`, p.token).send({ schema: schemaOf([BASIC_FIELDS[0]!]), revision: 0 });
    await call('post', `/manage/forms/${f.id}/publish`, p.token).send({});
    const versions = await call('get', `/manage/forms/${f.id}/versions`, p.token);
    const v1 = versions.body.data.find((v: { version_no: number }) => v.version_no === 1);
    const r = await call('post', `/manage/forms/${f.id}/versions/${v1.id}/republish`, p.token);
    expect(r.status).toBe(200);
    expect(r.body.data.published.version_no).toBe(3);
    expect(r.body.data.published.schema.pages[0].sections[0].fields).toHaveLength(3);
  });

  it('a key cannot change its type once published (historical answers keep their meaning)', async () => {
    const f = await publishedForm(p, schemaOf(BASIC_FIELDS), {}, { name: 'Types', slug: 'types' });
    const changed = schemaOf(BASIC_FIELDS.map((x) => (x.key === 'email' ? { ...x, type: 'number' as const } : x)));
    const d = await call('put', `/manage/forms/${f.id}/draft`, p.token).send({ schema: changed, revision: 0 });
    expect(d.body.data.issues.some((i: { message: string }) => /was a email field/.test(i.message))).toBe(true);
  });
});

describe('public paths', () => {
  it('resolves /project and /project/form, handles unknown and old paths safely', async () => {
    const f = await publishedForm(p, schemaOf(BASIC_FIELDS), {}, { name: 'Feedback', slug: 'feedback' });
    expect((await call('get', `/public/p/${p.slug}/feedback`)).status).toBe(200);
    expect((await call('get', `/public/p/${p.slug}/nope`)).status).toBe(404);
    expect((await call('get', `/public/p/no-such-project`)).status).toBe(404);
    /* The project's default form is the first one created ("Internship 2026", never published): not public. */
    expect((await call('get', `/public/p/${p.slug}`)).status).toBe(404);
    expect((await call('post', `/manage/forms/${f.id}/default`, p.token)).status).toBe(200);
    const def = await call('get', `/public/p/${p.slug}`);
    expect(def.status).toBe(200);
    expect(def.body.data.form.slug).toBe('feedback');
    /* Renaming keeps the old path as an alias that tells where to go. */
    expect((await call('patch', `/manage/forms/${f.id}/slug`, p.token).send({ slug: 'feedback-2026' })).status).toBe(200);
    const old = await call('get', `/public/p/${p.slug}/feedback`);
    expect(old.status).toBe(200);
    expect(old.body.data.redirectTo).toBe(`/${p.slug}/feedback-2026`);
    /* The alias cannot be taken by another form. */
    const other = await call('post', '/manage/forms', p.token).send({ name: 'Other', slug: 'feedback' });
    expect(other.status).toBe(409);
  });

  it('a project path renamed by the Super Admin keeps its alias and never goes to another project', async () => {
    const q = await createProject(root, { slug: 'training' });
    await publishedForm(q, schemaOf(BASIC_FIELDS), {}, { slug: 'apply' });
    await call('patch', `/platform/projects/${q.id}`, root).send({ slug: 'training-2026' });
    const old = await call('get', `/public/p/training/apply`);
    expect(old.body.data.redirectTo).toBe('/training-2026/apply');
    const taken = await call('post', '/platform/projects', root).send({ name: 'Training again', code: 'TRAINX', slug: 'training', admin: { name: 'A', email: 'z@x.test' } });
    expect(taken.status).toBe(409);
  });

  it('never exposes unpublished forms or staff flags', async () => {
    const draftOnly = await call('post', '/manage/forms', p.token).send({ name: 'Secret draft', slug: 'secret-draft' });
    expect(draftOnly.status).toBe(201);
    expect((await call('get', `/public/p/${p.slug}/secret-draft`)).status).toBe(404);
    const f = await publishedForm(p, schemaOf([{ ...BASIC_FIELDS[0]!, flags: { sensitive: true } }]), {}, { slug: 'flags' });
    const page = await call('get', `/public/p/${p.slug}/${f.slug}`);
    expect(JSON.stringify(page.body.data.schema)).not.toContain('sensitive');
  });
});

describe('lifecycle and schedule', () => {
  it('coming soon before the start, open in the window, closed after the end', async () => {
    const soon = await publishedForm(p, schemaOf(BASIC_FIELDS), { opensLocal: local(2 * HOUR), closesLocal: local(5 * HOUR) }, { slug: 'soon' });
    const s = await call('get', `/public/p/${p.slug}/${soon.slug}`);
    expect(s.body.data.availability.state).toBe('COMING_SOON');
    expect(s.body.data.schema).toBeUndefined();
    expect((await call('post', `/public/p/${p.slug}/${soon.slug}/application`)).status).toBe(409);

    const open = await publishedForm(p, schemaOf(BASIC_FIELDS), { opensLocal: local(-2 * HOUR), closesLocal: local(2 * HOUR) }, { slug: 'window' });
    expect((await call('get', `/public/p/${p.slug}/${open.slug}`)).body.data.availability.state).toBe('OPEN');
    const app = await anonymousApplication(p, open.slug);
    await app.save({ full_name: 'Asha Rao', email: 'asha@example.test', technology: 'java' }, app.revision);
    /* The end passes (moved into the past directly in the database, as time would). */
    await pool.query(`SET app.rls_bypass = 'on'; UPDATE forms SET closes_at = now() - interval '1 minute', opens_at = now() - interval '3 hours' WHERE id = '${open.id}'`);
    await pool.query(`RESET app.rls_bypass`);
    expect((await call('get', `/public/p/${p.slug}/${open.slug}`)).body.data.availability.state).toBe('CLOSED');
    const late = await app.submit();
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('FORM_UNAVAILABLE');
    /* The draft can still be viewed (allowDraftViewAfterClose), not written. */
    const view = await app.get();
    expect(view.status).toBe(200);
    expect(view.body.data.application.writable).toBe(false);
  });

  it('a grace period lets drafts started before the close be submitted', async () => {
    const f = await publishedForm(p, schemaOf(BASIC_FIELDS), { graceMinutes: 30 }, { slug: 'grace' });
    const app = await anonymousApplication(p, f.slug);
    await app.save({ full_name: 'Asha Rao', email: 'asha@example.test', technology: 'java' }, app.revision);
    /* The draft was started an hour ago; the form closed a moment ago (5 minutes of grace left and more). */
    await pool.query(`SET app.rls_bypass = 'on'; UPDATE applications SET created_at = now() - interval '1 hour' WHERE id = '${app.id}'; UPDATE forms SET closes_at = now() - interval '5 minutes' WHERE id = '${f.id}'`);
    await pool.query(`RESET app.rls_bypass`);
    expect((await call('post', `/public/p/${p.slug}/${f.slug}/application`)).status).toBe(409);
    expect((await app.submit()).status).toBe(200);
  });

  it('pause overrides the schedule; resume, close and reopen follow the rules', async () => {
    const f = await publishedForm(p, schemaOf(BASIC_FIELDS), { opensLocal: local(-HOUR), closesLocal: local(5 * HOUR), messages: { paused: 'Back at 6 pm' } }, { slug: 'pausable' });
    expect((await call('post', `/manage/forms/${f.id}/state`, p.token).send({ action: 'pause' })).status).toBe(200);
    const paused = await call('get', `/public/p/${p.slug}/${f.slug}`);
    expect(paused.body.data.availability).toEqual({ state: 'PAUSED', message: 'Back at 6 pm' });
    expect((await call('post', `/manage/forms/${f.id}/state`, p.token).send({ action: 'reopen' })).status).toBe(409);
    await call('post', `/manage/forms/${f.id}/state`, p.token).send({ action: 'resume' });
    expect((await call('get', `/public/p/${p.slug}/${f.slug}`)).body.data.availability.state).toBe('OPEN');
    await call('post', `/manage/forms/${f.id}/state`, p.token).send({ action: 'close' });
    expect((await call('get', `/public/p/${p.slug}/${f.slug}`)).body.data.availability.state).toBe('CLOSED');
    await call('post', `/manage/forms/${f.id}/state`, p.token).send({ action: 'reopen' });
    await call('post', `/manage/forms/${f.id}/state`, p.token).send({ action: 'archive' });
    expect((await call('get', `/public/p/${p.slug}/${f.slug}`)).status).toBe(404);
  });

  it('stores schedule times in UTC from the form time zone and refuses an end before the start', async () => {
    const c = await call('post', '/manage/forms', p.token).send({ name: 'Zones' });
    const s = await call('patch', `/manage/forms/${c.body.data.id}/settings`, p.token).send({ timezone: 'Asia/Kolkata', opensLocal: '2027-01-10T09:00', closesLocal: '2027-01-20T17:30' });
    expect(new Date(s.body.data.opens_at).toISOString()).toBe('2027-01-10T03:30:00.000Z');
    expect(s.body.data.closes_local).toBe('2027-01-20T17:30');
    const bad = await call('patch', `/manage/forms/${c.body.data.id}/settings`, p.token).send({ opensLocal: '2027-01-20T09:00', closesLocal: '2027-01-10T09:00' });
    expect(bad.status).toBe(422);
  });

  it('a target never closes the form; a hard cap does, atomically under concurrent submissions', async () => {
    const t = await publishedForm(p, schemaOf(BASIC_FIELDS), { targetCount: 1 }, { slug: 'target-only' });
    await submitAnonymous(p, t.slug, { full_name: 'A One', email: 'a1@example.test', technology: 'java' });
    await submitAnonymous(p, t.slug, { full_name: 'A Two', email: 'a2@example.test', technology: 'java' });
    expect((await call('get', `/public/p/${p.slug}/${t.slug}`)).body.data.availability.state).toBe('OPEN');

    const capped = await publishedForm(p, schemaOf(BASIC_FIELDS), { hardCap: 3 }, { slug: 'capped' });
    const apps = await Promise.all(Array.from({ length: 6 }, () => anonymousApplication(p, capped.slug)));
    await Promise.all(apps.map((a, i) => a.save({ full_name: `Person ${i}`, email: `p${i}@example.test`, technology: 'python' }, a.revision)));
    const results = await Promise.all(apps.map((a) => a.submit()));
    expect(results.filter((r) => r.status === 200)).toHaveLength(3);
    expect(results.filter((r) => r.status === 409)).toHaveLength(3);
    expect((await call('get', `/public/p/${p.slug}/${capped.slug}`)).body.data.availability.state).toBe('CLOSED');
  });

  it('deletion is blocked by applications and published versions; archive instead', async () => {
    const f = await publishedForm(p, schemaOf(BASIC_FIELDS), {}, { slug: 'nodelete' });
    await submitAnonymous(p, f.slug, { full_name: 'Asha Rao', email: 'asha@example.test', technology: 'java' });
    const r = await call('delete', `/manage/forms/${f.id}`, p.token);
    expect(r.status).toBe(409);
    expect(r.body.message).toMatch(/1 application and 1 published version/);
    const unpublished = await call('post', '/manage/forms', p.token).send({ name: 'Throwaway' });
    expect((await call('delete', `/manage/forms/${unpublished.body.data.id}`, p.token)).status).toBe(200);
  });
});
