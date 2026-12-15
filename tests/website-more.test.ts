import supertest from 'supertest';
import { describe, expect, it } from 'vitest';
import { defaultSite, newSection, type SiteConfig } from '../src/engine';
import { API, app, BASIC_FIELDS, call, createProject, publishedForm, schemaOf, superAdmin, useDatabase, type TestProject } from './helpers/setup';

useDatabase();

const PDF = Buffer.from('%PDF-1.4\n%test\n1 0 obj << >> endobj\n%%EOF\n');
const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
const upload = (p: TestProject, path: string, data: Buffer, name: string) => supertest(app).post(`${API}${path}`).set('Authorization', `Bearer ${p.token}`).attach('file', data, name);
const save = (p: TestProject, site: unknown, revision: number) => call('put', '/manage/website', p.token).send({ site, revision });
const add = (site: SiteConfig, type: Parameters<typeof newSection>[0], content: Record<string, unknown> = {}) => {
  const s = newSection(type, { ids: site.sections.map((x) => x.id), anchors: site.sections.map((x) => x.anchor) });
  s.content = { ...s.content, ...content };
  site.sections.push(s);
  return s;
};
async function publish(p: TestProject, site: SiteConfig) {
  const rev = (await call('get', '/manage/website', p.token)).body.data.revision as number;
  const saved = await save(p, site, rev);
  expect(saved.status).toBe(200);
  const pub = await call('post', '/manage/website/publish', p.token).send({ revision: saved.body.data.revision });
  expect(pub.status).toBe(200);
  return pub.body.data;
}

describe('website: versions, documents, timing, live numbers', () => {
  it('keeps every publication and restores an earlier one into the draft', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    const one = defaultSite('One');
    expect((await publish(p, one)).version).toBe(1);
    const two = clone(one);
    two.seo.title = 'Second';
    expect((await publish(p, two)).version).toBe(2);
    const versions = (await call('get', '/manage/website/versions', p.token)).body.data;
    expect(versions.map((v: { version_no: number }) => v.version_no)).toEqual([2, 1]);
    const rev = (await call('get', '/manage/website', p.token)).body.data.revision;
    expect((await call('post', `/manage/website/versions/${versions[1].id}/restore`, p.token).send({ revision: rev - 1 })).status).toBe(409);
    const restored = await call('post', `/manage/website/versions/${versions[1].id}/restore`, p.token).send({ revision: rev });
    expect(restored.status).toBe(200);
    const w = (await call('get', '/manage/website', p.token)).body.data;
    expect(w.draft.seo.title).toBe('One');
    expect(w.changed).toBe(true);
    /* Another project cannot see or restore them. */
    const other = await createProject(root);
    expect((await call('get', '/manage/website/versions', other.token)).body.data).toHaveLength(0);
    expect((await call('post', `/manage/website/versions/${versions[1].id}/restore`, other.token).send({ revision: 0 })).status).toBe(404);
  });

  it('PDF documents are separate from pictures and download under their name', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    expect((await upload(p, '/manage/website/documents', PNG, 'x.png')).status).toBe(422);
    expect((await upload(p, '/manage/website/images', PDF, 'x.pdf')).status).toBe(422);
    const doc = await upload(p, '/manage/website/documents', PDF, 'Guidelines 2026.pdf');
    expect(doc.status).toBe(201);
    expect(doc.body.data).toMatchObject({ kind: 'DOCUMENT', file_name: 'Guidelines 2026.pdf' });
    const file = await supertest(app).get(`${API}/assets/${doc.body.data.id}`);
    expect(file.status).toBe(200);
    expect(file.headers['content-disposition']).toContain('attachment');
    expect(file.headers['content-disposition']).toContain('Guidelines 2026.pdf');
    const site = defaultSite('Docs');
    add(site, 'downloads', { items: [{ icon: 'file', title: 'Guidelines', text: '', document: doc.body.data.id, buttonLabel: 'Download' }] });
    add(site, 'notices', { items: [{ date: '2026-12-30', badge: 'NEW', title: 'Merit list', text: 'Published.', document: doc.body.data.id, link: 'https://example.test/list', linkLabel: 'Open' }] });
    const s = site.sections.at(-1)!;
    s.schedule = { from: '2026-12-01T04:30:00.000Z', until: '2027-01-31T18:29:00.000Z' };
    expect((await save(p, site, 0)).status).toBe(200);
    /* A PDF is not a picture. */
    const wrong = clone(site);
    wrong.header.logo = doc.body.data.id;
    expect((await save(p, wrong, 1)).status).toBe(422);
  });

  it('timed sections and the announcement reach visitors only within their time; bad addresses are refused', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    await publishedForm(p, schemaOf(BASIC_FIELDS), {}, { slug: 'apply' });
    const site = defaultSite('Timed');
    const past = new Date(Date.now() - 86_400_000).toISOString();
    const future = new Date(Date.now() + 86_400_000).toISOString();
    const gone = add(site, 'notices');
    gone.schedule = { until: past };
    const later = add(site, 'faq');
    later.schedule = { from: future };
    const now = add(site, 'video', { url: 'https://youtu.be/dQw4w9WgXcQ' });
    now.schedule = { from: past, until: future };
    site.announcement = { enabled: true, text: 'Last date: **30 December**', buttons: [], dismissible: true, schedule: { from: future } };
    await publish(p, site);
    await call('patch', '/manage/website/settings', p.token).send({ enabled: true });
    const pub = (await call('get', `/public/site/${p.slug}`)).body.data;
    const ids = pub.site.sections.map((s: { id: string }) => s.id);
    expect(ids).toContain(now.id);
    expect(ids).not.toContain(gone.id);
    expect(ids).not.toContain(later.id);
    expect(pub.site.announcement.enabled).toBe(false);
    for (const [name, change] of [
      ['video elsewhere', (s: SiteConfig) => (s.sections.at(-1)!.content.url = 'https://evil.example/video')],
      ['bad date', (s: SiteConfig) => add(s, 'notices', { items: [{ date: '30-12-2026', badge: '', title: 'x', text: '', document: null, link: '', linkLabel: '' }] })],
      ['script link', (s: SiteConfig) => add(s, 'logos', { items: [{ image: null, name: 'x', link: 'javascript:alert(1)' }] })],
      ['until before from', (s: SiteConfig) => (s.sections.at(-1)!.schedule = { from: future, until: past })],
      ['announcement without text', (s: SiteConfig) => (s.announcement = { enabled: true, text: '', buttons: [], dismissible: false })],
    ] as const) {
      const bad = clone(site);
      change(bad);
      expect((await save(p, bad, (await call('get', '/manage/website', p.token)).body.data.revision)).status, name).toBe(422);
    }
  });

  it('counts reach visitors only for the forms whose live numbers the website shows', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    const f = await publishedForm(p, schemaOf(BASIC_FIELDS), { hardCap: 50, targetCount: 40 }, { slug: 'apply' });
    await publishedForm(p, schemaOf(BASIC_FIELDS), {}, { slug: 'other' });
    const site = defaultSite('Live');
    await publish(p, site);
    await call('patch', '/manage/website/settings', p.token).send({ enabled: true });
    let forms = (await call('get', `/public/site/${p.slug}`)).body.data.forms as Record<string, unknown>[];
    expect(forms.every((x) => !('submitted' in x))).toBe(true);
    add(site, 'liveStats', { items: [{ icon: 'users', metric: 'seatsLeft', form: f.slug, label: 'Seats left' }] });
    await publish(p, site);
    forms = (await call('get', `/public/site/${p.slug}`)).body.data.forms;
    expect(forms.find((x) => x.slug === 'apply')).toMatchObject({ submitted: 0, cap: 50, target: 40 });
    expect(forms.find((x) => x.slug === 'other')).not.toHaveProperty('submitted');
  });
});

describe('platform settings', () => {
  it('Super Admins set the name, colours and support contact; everyone reads them; nothing else is accepted', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    expect((await call('get', '/public/platform')).body.data).toMatchObject({ name: 'Forms Platform', primaryColor: '#4f46e5' });
    expect((await call('put', '/platform/settings', p.token).send({ name: 'X' })).status).toBe(401);
    expect((await call('put', '/platform/settings', root).send({ primaryColor: 'red' })).status).toBe(422);
    /* The logo letters were removed: an old client sending them is refused. */
    expect((await call('put', '/platform/settings', root).send({ mark: 'F' })).status).toBe(422);
    expect((await call('put', '/platform/settings', root).send({ css: 'x' })).status).toBe(422);
    const saved = await call('put', '/platform/settings', root).send({ name: 'Skill Portal', primaryColor: '#0f766e', supportEmail: 'help@example.test', loginNote: 'Ask your programme office for an account.' });
    expect(saved.status).toBe(200);
    expect((await call('get', '/public/platform')).body.data).toMatchObject({ name: 'Skill Portal', primaryColor: '#0f766e', accentColor: '#0284c7', supportEmail: 'help@example.test' });
    /* Cleared values fall back to the defaults. */
    await call('put', '/platform/settings', root).send({ supportEmail: null, name: 'Forms Platform', primaryColor: '#4f46e5', loginNote: null });
    expect((await call('get', '/public/platform')).body.data).toMatchObject({ name: 'Forms Platform', supportEmail: null, loginNote: null });
  });
});
