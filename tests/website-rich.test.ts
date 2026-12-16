import supertest from 'supertest';
import { describe, expect, it } from 'vitest';
import { checkSite, defaultSite, isRichHtml, markdownToHtml, newSection, richImageIds, richPlainText, toolsFor, type SiteConfig } from '../src/engine';
import { sanitizeRichHtml } from '../src/lib/rich-html';
import { API, app, call, createProject, superAdmin, useDatabase, type TestProject } from './helpers/setup';

/* Rich texts from the website builder's text editor (CKEditor 5): cleaned on the server, project pictures only. */

useDatabase();

const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
const save = (p: TestProject, site: unknown, revision: number) => call('put', '/manage/website', p.token).send({ site, revision });
const uploadImage = (p: TestProject) => supertest(app).post(`${API}/manage/website/images`).set('Authorization', `Bearer ${p.token}`).attach('file', PNG, 'pic.png');
const custom = (site: SiteConfig, body: string, extra: Record<string, unknown> = {}) => {
  const s = newSection('customContent', { ids: site.sections.map((x) => x.id), anchors: site.sections.map((x) => x.anchor) });
  s.content = { ...s.content, body, ...extra };
  site.sections.push(s);
  return s;
};
const revisionOf = async (p: TestProject) => (await call('get', '/manage/website', p.token)).body.data.revision as number;

describe('rich texts: engine', () => {
  it('tells editor HTML from older Markdown and converts Markdown for the editor', () => {
    expect(isRichHtml('<p>x</p>')).toBe(true);
    expect(isRichHtml('**bold** text')).toBe(false);
    expect(markdownToHtml('Hello **you** and *me*\nnext line\n\n- one\n- two\n\n1. a\n2. b\n\n## Title\n\n[site](https://example.org) <b>')).toBe(
      '<p>Hello <strong>you</strong> and <em>me</em><br>next line</p><ul><li>one</li><li>two</li></ul><ol><li>a</li><li>b</li></ol><h3>Title</h3><p><a href="https://example.org">site</a> &lt;b&gt;</p>',
    );
    expect(markdownToHtml('')).toBe('');
    expect(richPlainText('<h3>Hi</h3><p>a &amp; b<br>c</p><ul><li>x</li></ul>')).toBe('Hi\na & b\nc\nx');
    expect(richPlainText('**bold** [link](https://x.org)')).toBe('bold link');
    expect(richImageIds('<figure class="image"><img src="/api/v1/assets/0b0f4a3e-2a1b-4c3d-9e8f-123456789abc"></figure><img src="https://evil.example/x.png">')).toEqual(['0b0f4a3e-2a1b-4c3d-9e8f-123456789abc']);
  });

  it('gives each field the tools of its level that the project switched on', () => {
    expect(toolsFor('line')).toEqual(['emphasis', 'colours', 'links']);
    expect(toolsFor('full')).toContain('tables');
    expect(toolsFor('short')).not.toContain('pictures');
    expect(toolsFor('full', ['links', 'tables'])).toEqual(['links', 'tables']);
    expect(toolsFor('short', ['tables'])).toEqual([]);
  });

  it('checks text length without the markup and limits the markup', () => {
    const site = defaultSite('Rich');
    custom(site, `<p>${'a'.repeat(20000)}</p>`);
    expect(checkSite(site)).toEqual([]);
    site.sections.at(-1)!.content.body = `<p>${'a'.repeat(20001)}</p>`;
    expect(checkSite(site).map((i) => i.message)).toContain('At most 20000 characters of text');
    site.sections.at(-1)!.content.body = `<p>${'<strong></strong>'.repeat(12000)}x</p>`;
    expect(checkSite(site).map((i) => i.message)).toContain('This text has too much formatting; simplify it');
  });

  it('counts the text, not the markup, of section descriptions and footer texts', () => {
    const site = defaultSite('Lengths');
    site.sections[0]!.content.tagline = `<p><strong>${'a'.repeat(240)}</strong></p>`;
    site.footer.ctaText = `<p>${'b'.repeat(300)}</p>`;
    expect(checkSite(site)).toEqual([]);
    site.sections[0]!.content.tagline = `<p>${'a'.repeat(241)}</p>`;
    site.footer.ctaText = `<p>${'b'.repeat(301)}</p>`;
    expect(checkSite(site).sort((x, y) => x.path.localeCompare(y.path))).toEqual([
      { path: 'footer.ctaText', message: 'At most 300 characters of text' },
      { path: 'sections.0.content.tagline', message: 'At most 240 characters of text' },
    ]);
  });

  it('removes everything outside the vocabulary', () => {
    const clean = sanitizeRichHtml(
      [
        '<p class="ws-al-center evil" onclick="x()">Hi <strong>there</strong><script>alert(1)</script></p>',
        '<p><a href="javascript:alert(1)">bad</a> <a href="https://example.org">ok</a> <a href="#faqs">section</a> <a href="java&#115;cript:alert(1)">encoded</a></p>',
        '<p><span style="color:#ff0000;position:fixed;background-image:url(x)">red</span><span style="color:expression(alert(1))">x</span></p>',
        '<figure class="image image_resized" style="width:50%;"><img src="/api/v1/assets/0b0f4a3e-2a1b-4c3d-9e8f-123456789abc" alt="A" width="800" onerror="x"></figure>',
        '<p>x<img src="https://evil.example/a.png">y<img src="data:image/png;base64,AAAA"></p>',
        '<iframe src="https://x"></iframe><style>body{}</style><svg><script>1</script></svg><form><input></form><p>after</p>',
      ].join(''),
    );
    expect(clean).toBe(
      '<p class="ws-al-center">Hi <strong>there</strong></p>' +
        '<p><span>bad</span> <a href="https://example.org" target="_blank" rel="noopener noreferrer">ok</a> <a href="#faqs">section</a> <span>encoded</span></p>' +
        '<p><span style="color:#ff0000">red</span><span>x</span></p>' +
        '<figure class="image image_resized" style="width:50%"><img src="/api/v1/assets/0b0f4a3e-2a1b-4c3d-9e8f-123456789abc" alt="A" width="800" /></figure>' +
        '<p>xy</p>' +
        '<p>after</p>',
    );
    /* Older Markdown texts are never read as HTML and stay as they are. */
    expect(sanitizeRichHtml('plain **markdown** <script>x</script>')).toBe('plain **markdown** <script>x</script>');
  });
});

describe('rich texts: website API', () => {
  it('stores rich texts cleaned and shows them to visitors as stored', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    const site = defaultSite('Rich');
    custom(site, '<h3 class="ws-al-center">Title</h3><p onmouseover="x()">Text <a href="javascript:alert(1)">bad</a><script>alert(1)</script></p><table><tbody><tr><td colspan="2">cell</td></tr></tbody></table>');
    site.sections[1]!.content.body = '<p>About <u>us</u> <img src=x onerror=alert(1)></p>';
    site.footer.description = '<p><em>Footer</em><iframe src="https://x"></iframe></p>';
    site.announcement = { enabled: true, text: '<p><strong>Last date:</strong> 30 December</p>', buttons: [], dismissible: true };
    const saved = await save(p, site, 0);
    expect(saved.status).toBe(200);
    const draft = (await call('get', '/manage/website', p.token)).body.data.draft as SiteConfig;
    expect(draft.sections.at(-1)!.content.body).toBe('<h3 class="ws-al-center">Title</h3><p>Text <span>bad</span></p><table><tbody><tr><td colspan="2">cell</td></tr></tbody></table>');
    expect(draft.sections[1]!.content.body).toBe('<p>About <u>us</u> </p>');
    expect(draft.footer.description).toBe('<p><em>Footer</em></p>');
    expect(draft.announcement!.text).toBe('<p><strong>Last date:</strong> 30 December</p>');
    /* The save answers with the stored (cleaned) draft. */
    expect(saved.body.data.draft.sections.at(-1).content.body).toBe(draft.sections.at(-1)!.content.body);
    /* Older Markdown texts are kept unchanged. */
    expect(draft.sections[0]!.content.body).toBe(site.sections[0]!.content.body);

    expect((await call('post', '/manage/website/publish', p.token).send({ revision: saved.body.data.revision })).status).toBe(200);
    await call('patch', '/manage/website/settings', p.token).send({ enabled: true });
    const pub = (await call('get', `/public/site/${p.slug}`)).body.data;
    expect(pub.mode).toBe('website');
    expect(JSON.stringify(pub.site)).not.toMatch(/<script|onmouseover|onerror|javascript:|<iframe/i);
    expect(pub.site.sections.find((s: { type: string }) => s.type === 'customContent').content.body).toContain('<td colspan="2">cell</td>');
  });

  it('cleans section descriptions and footer texts like every rich text, and keeps older plain texts', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    const site = defaultSite('Texts');
    const hero = site.sections[0]!;
    hero.content.tagline = '<p>Free <strong>for all</strong><script>alert(1)</script></p>';
    hero.content.note = 'Seats are limited & go fast';
    hero.content.card = { ...(hero.content.card as Record<string, unknown>), items: [{ icon: 'check', text: '<p><em>Certificate</em><img src=x onerror=alert(1)></p>' }] };
    site.footer.ctaText = '<p>Apply <a href="javascript:alert(1)">now</a></p>';
    site.footer.note = '<p>Made with <u>care</u></p>';
    site.footer.address = '12 Main Road, Nashik';
    expect((await save(p, site, 0)).status).toBe(200);
    const draft = (await call('get', '/manage/website', p.token)).body.data.draft as SiteConfig;
    const c = draft.sections[0]!.content;
    expect(c.tagline).toBe('<p>Free <strong>for all</strong></p>');
    expect(c.note).toBe('Seats are limited & go fast');
    expect((c.card as { items: { text: string }[] }).items[0]!.text).toBe('<p><em>Certificate</em></p>');
    expect([draft.footer.ctaText, draft.footer.note, draft.footer.address]).toEqual(['<p>Apply <span>now</span></p>', '<p>Made with <u>care</u></p>', '12 Main Road, Nashik']);

    /* A picture in a footer text must be one of the project's files too. */
    const foreign = defaultSite('Texts');
    foreign.footer.note = '<figure class="image"><img src="/api/v1/assets/0b0f4a3e-2a1b-4c3d-9e8f-123456789abc"></figure>';
    expect((await save(p, foreign, await revisionOf(p))).status).toBe(422);
  });

  it('pictures in rich texts must be pictures of the same project', async () => {
    const root = await superAdmin();
    const a = await createProject(root);
    const b = await createProject(root);
    const up = await uploadImage(a);
    expect(up.status).toBe(201);
    const html = `<figure class="image"><img src="/api/v1/assets/${up.body.data.id}" alt="Lab"></figure>`;
    const mine = defaultSite('A');
    custom(mine, html);
    expect((await save(a, mine, 0)).status).toBe(200);
    expect((await call('get', '/manage/website', a.token)).body.data.draft.sections.at(-1).content.body).toContain(up.body.data.id);
    /* Project B cannot show A's picture, not even inside a rich text. */
    const theirs = defaultSite('B');
    custom(theirs, html);
    const r = await save(b, theirs, 0);
    expect(r.status).toBe(422);
    /* An unknown file is refused the same way. */
    const unknown = defaultSite('A');
    custom(unknown, '<figure class="image"><img src="/api/v1/assets/0b0f4a3e-2a1b-4c3d-9e8f-123456789abc"></figure>');
    expect((await save(a, unknown, await revisionOf(a))).status).toBe(422);
  });

  it('keeps the project choice of editor tools and refuses unknown tools', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    const site = defaultSite('Tools');
    site.editor = { tools: ['links', 'lists', 'tables'] };
    expect((await save(p, site, 0)).status).toBe(200);
    expect((await call('get', '/manage/website', p.token)).body.data.draft.editor).toEqual({ tools: ['links', 'lists', 'tables'] });
    const rev = await revisionOf(p);
    for (const tools of [['links', 'scripts'], ['links', 'links'], 'links']) {
      const bad = defaultSite('Tools') as unknown as Record<string, unknown>;
      bad.editor = { tools };
      expect((await save(p, bad, rev)).status, JSON.stringify(tools)).toBe(422);
    }
    const extra = defaultSite('Tools') as unknown as Record<string, unknown>;
    extra.editor = { tools: [], html: true };
    expect((await save(p, extra, rev)).status).toBe(422);
  });
});
