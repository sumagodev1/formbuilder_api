import supertest from 'supertest';
import { describe, expect, it } from 'vitest';
import { defaultSite, newSection, type SiteConfig } from '../src/engine';
import { API, app, BASIC_FIELDS, call, createProject, memberWith, publishedForm, schemaOf, superAdmin, useDatabase, type TestProject } from './helpers/setup';

useDatabase();

const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

async function load(p: TestProject) {
  const r = await call('get', '/manage/website', p.token);
  expect(r.status).toBe(200);
  return r.body.data as { draft: SiteConfig; revision: number; enabled: boolean; published: boolean; changed: boolean; forms: { slug: string; open: boolean }[] };
}
const save = (p: TestProject, site: unknown, revision: number, token = p.token) => call('put', '/manage/website', token).send({ site, revision });
const uploadImage = (p: TestProject) => supertest(app).post(`${API}/manage/website/images`).set('Authorization', `Bearer ${p.token}`).attach('file', PNG, 'hero.png');

describe('project website', () => {
  it('starts from a complete template, saves drafts with revisions and refuses a stale save', async () => {
    const root = await superAdmin();
    const p = await createProject(root, { name: 'Internship Program' });
    const w = await load(p);
    expect(w.revision).toBe(0);
    expect(w.enabled).toBe(false);
    expect(w.draft.sections.map((s) => s.type)).toEqual(['hero', 'about', 'cards', 'facts', 'features', 'checklist', 'iconList', 'steps', 'highlights', 'faq', 'cta']);
    expect(w.draft.header.titleLine1).toBe('INTERNSHIP PROGRAM');
    const first = await save(p, w.draft, 0);
    expect(first.status).toBe(200);
    expect(first.body.data.revision).toBe(1);
    const site = clone(w.draft);
    site.theme.primary = '#0f766e';
    site.sections[0]!.style.title = { color: '#112233', size: '4xl', weight: 'extrabold', font: 'playfair-display' };
    expect((await save(p, site, 1)).status).toBe(200);
    const stale = await save(p, site, 1);
    expect(stale.status).toBe(409);
    expect((await load(p)).draft.theme.primary).toBe('#0f766e');
  });

  it('accepts only what the catalogue describes: no scripts, unknown settings, bad colours or links', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    const base = defaultSite('X');
    const variants: [string, (s: SiteConfig) => void][] = [
      ['javascript link', (s) => (s.header.buttons[1] = { label: 'Go', action: 'url', url: 'javascript:alert(1)', variant: 'primary' })],
      ['unknown key', (s) => ((s.sections[0]!.content as Record<string, unknown>).html = '<script>x</script>')],
      ['bad colour', (s) => (s.theme.primary = 'red; background:url(x)')],
      ['unknown icon', (s) => ((s.sections[1]!.content.items as { icon: string }[])[0]!.icon = 'evil')],
      ['unknown font', (s) => ((s.theme as unknown as Record<string, string>).headingFont = 'Comic Sans')],
      ['duplicate anchor', (s) => (s.sections[2]!.anchor = s.sections[1]!.anchor)],
      ['button to a missing section', (s) => (s.header.buttons[1] = { label: 'More', action: 'section', section: 'nowhere', variant: 'primary' })],
      ['unknown section type', (s) => ((s.sections[0] as unknown as Record<string, string>).type = 'iframe')],
      ['text too long', (s) => ((s.sections[0]!.content as Record<string, unknown>).tagline = 'x'.repeat(5000))],
      ['picture of nobody', (s) => (s.header.logo = '00000000-0000-4000-8000-000000000000')],
    ];
    for (const [name, change] of variants) {
      const s = clone(base);
      change(s);
      const r = await save(p, s, 0);
      expect(r.status, name).toBe(422);
    }
    const tooMany = clone(base);
    while (tooMany.sections.length <= 30) tooMany.sections.push(newSection('faq', { ids: tooMany.sections.map((x) => x.id), anchors: tooMany.sections.map((x) => x.anchor) }));
    expect((await save(p, tooMany, 0)).status).toBe(422);
    const third = clone(base);
    third.header.buttons.push({ label: 'Third', action: 'apply', variant: 'primary' });
    expect((await save(p, third, 0)).status).toBe(422);
    const ok = clone(base);
    ok.header.buttons[1] = { label: 'Mail us', action: 'url', url: 'mailto:office@example.test', variant: 'outline' };
    ok.footer.buttons[1] = { label: 'Programmes', action: 'section', section: 'programmes', variant: 'light' };
    expect((await save(p, ok, 0)).status).toBe(200);
  });

  it('pictures must belong to the project', async () => {
    const root = await superAdmin();
    const a = await createProject(root);
    const b = await createProject(root);
    const up = await uploadImage(a);
    expect(up.status).toBe(201);
    expect(up.body.data.kind).toBe('IMAGE');
    expect((await call('get', '/manage/website/images', a.token)).body.data.map((i: { id: string }) => i.id)).toContain(up.body.data.id);
    expect((await call('get', '/manage/website/images', b.token)).body.data).toHaveLength(0);
    const mine = defaultSite('A');
    mine.header.logo = up.body.data.id;
    expect((await save(a, mine, 0)).status).toBe(200);
    /* Another project cannot use (or even see) that picture. */
    const theirs = defaultSite('B');
    theirs.header.logo = up.body.data.id;
    expect((await save(b, theirs, 0)).status).toBe(422);
    expect((await call('get', '/manage/website', b.token)).body.data.draft.header.logo).toBeNull();
  });

  it('visitors see the website only once it is published and switched on; otherwise the form', async () => {
    const root = await superAdmin();
    const p = await createProject(root, { slug: 'websiteproject' });
    const f = await publishedForm(p, schemaOf(BASIC_FIELDS), {}, { slug: 'apply' });
    expect((await call('get', `/public/site/${p.slug}`)).body.data.mode).toBe('form');
    const w = await load(p);
    expect(w.forms).toEqual([expect.objectContaining({ slug: f.slug, open: true })]);
    /* Not before it is published. */
    expect((await call('patch', '/manage/website/settings', p.token).send({ enabled: true })).status).toBe(422);
    await save(p, w.draft, 0);
    expect((await call('post', '/manage/website/publish', p.token).send({ revision: 0 })).status).toBe(409);
    const pub = await call('post', '/manage/website/publish', p.token).send({ revision: 1 });
    expect(pub.status).toBe(200);
    expect((await call('get', `/public/site/${p.slug}`)).body.data.mode).toBe('form');
    expect((await call('patch', '/manage/website/settings', p.token).send({ enabled: true })).status).toBe(200);
    const site = await call('get', `/public/site/${p.slug}`);
    expect(site.status).toBe(200);
    expect(site.body.data.mode).toBe('website');
    expect(site.body.data.site.sections).toHaveLength(11);
    expect(site.body.data.forms).toEqual([expect.objectContaining({ slug: 'apply', name: expect.any(String), authMode: 'ANONYMOUS', open: true, state: 'OPEN' })]);
    /* No live numbers on this website: no counts for visitors. */
    expect(site.body.data.forms[0]).not.toHaveProperty('submitted');
    expect((await call('get', `/public/p/${p.slug}/apply`)).body.data.project.website).toBe(true);
    /* A draft change is not visible until it is published again. */
    const changed = clone(w.draft);
    changed.seo.title = 'Changed title';
    expect((await save(p, changed, 1)).body.data.changed).toBe(true);
    expect((await call('get', `/public/site/${p.slug}`)).body.data.site.seo.title).not.toBe('Changed title');
    /* Off again: straight to the form. */
    await call('patch', '/manage/website/settings', p.token).send({ enabled: false });
    expect((await call('get', `/public/site/${p.slug}`)).body.data.mode).toBe('form');
    expect((await call('get', `/public/p/${p.slug}/apply`)).body.data.project.website).toBe(false);
    /* Unknown and deactivated projects have no website. */
    expect((await call('get', '/public/site/nosuchproject')).status).toBe(404);
    await call('patch', '/manage/website/settings', p.token).send({ enabled: true });
    await call('patch', `/platform/projects/${p.id}`, root).send({ status: 'INACTIVE' });
    expect((await call('get', `/public/site/${p.slug}`)).status).toBe(404);
  });

  it('only members allowed to edit branding change the website; reset keeps the published copy', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    const viewer = await memberWith(p, ['branding.view']);
    const outsider = await memberWith(p, ['applications.view']);
    expect((await call('get', '/manage/website', viewer.token)).status).toBe(200);
    expect((await call('get', '/manage/website', outsider.token)).status).toBe(403);
    const w = await load(p);
    expect((await save(p, w.draft, 0, viewer.token)).status).toBe(403);
    expect((await call('patch', '/manage/website/settings', viewer.token).send({ enabled: false })).status).toBe(403);
    await save(p, w.draft, 0);
    await call('post', '/manage/website/publish', p.token).send({ revision: 1 });
    const reset = await call('post', '/manage/website/reset', p.token).send({ template: 'blank', revision: 1 });
    expect(reset.status).toBe(200);
    expect(reset.body.data.draft.sections).toHaveLength(1);
    const after = await load(p);
    expect(after.published).toBe(true);
    expect(after.changed).toBe(true);
    const audit = await call('get', '/manage/audit?resource=website', p.token);
    expect(audit.body.data.map((a: { action: string }) => a.action)).toEqual(expect.arrayContaining(['website.published', 'website.reset']));
  });
});
