import { describe, expect, it } from 'vitest';
import { BASIC_FIELDS, call, createProject, schemaOf, superAdmin, unique, useDatabase } from './helpers/setup';

useDatabase();

/*
 * Description fields take formatted text from the description editor. The server keeps only the description vocabulary
 * (engine DESCRIPTION_TAGS, fonts of RICH_FONTS) and makes links to other sites open in a new tab; plain text stays as
 * it was. The limit counts the words, not the formatting.
 */
const errorsOf = (body: { error?: { details?: { field?: string; message: string }[] } }) => {
  const out: Record<string, string[]> = {};
  for (const d of body.error?.details ?? []) (out[d.field ?? ''] ??= []).push(d.message);
  return out;
};

const HOSTILE = [
  '<p>Hello <strong>bold</strong> <u>under</u></p>',
  '<script>alert(1)</script>',
  '<p><img src="x" onerror="alert(1)">',
  '<a href="javascript:alert(1)">bad link</a> ',
  '<a href="https://example.com" onclick="steal()">good link</a></p>',
  '<h2>A heading</h2>',
  '<ul><li>One</li><li>Two</li></ul>',
  '<p><span style="font-family:Georgia, serif;color:#e50935">serif red</span> ',
  '<span style="font-family:Comic Sans MS;position:fixed">comic</span></p>',
  '<iframe src="https://evil.example"></iframe>',
].join('');

describe('rich descriptions', () => {
  it('keeps the formatting of a project description and drops everything that could run', async () => {
    const root = await superAdmin();
    const c = await call('post', '/platform/projects', root).send({ name: `Rich ${unique()}`, description: HOSTILE, admin: { name: 'Asha Rao', email: `${unique('adm')}@example.test` } });
    expect(c.status).toBe(201);
    const d = (await call('get', `/platform/projects/${c.body.data.id}`, root)).body.data.description as string;
    expect(d).toContain('<strong>bold</strong>');
    expect(d).toContain('<u>under</u>');
    expect(d).toContain('<ul><li>One</li><li>Two</li></ul>');
    expect(d).toContain('<a href="https://example.com" target="_blank" rel="noopener noreferrer">good link</a>');
    expect(d).toContain('<span>bad link</span>');
    expect(d).toContain('<span style="font-family:Georgia, serif;color:#e50935">serif red</span>');
    expect(d).toContain('<span>comic</span>');
    /* Headings are not description markup: the words stay. */
    expect(d).toContain('A heading');
    expect(d).not.toMatch(/<h2|<script|<img|<iframe|onerror|onclick|javascript:|alert\(1\)|position/i);
  });

  it('leaves plain text alone, counts words rather than markup, and stores an emptied editor as nothing', async () => {
    const root = await superAdmin();
    const admin = () => ({ name: 'Asha Rao', email: `${unique('adm')}@example.test` });
    const plain = await call('post', '/platform/projects', root).send({ name: `Plain ${unique()}`, description: 'Line one\nVisit www.example.com & <b>not html</b>', admin: admin() });
    expect(plain.status).toBe(201);
    expect((await call('get', `/platform/projects/${plain.body.data.id}`, root)).body.data.description).toBe('Line one\nVisit www.example.com & <b>not html</b>');

    /* 2000 characters of text in heavy formatting fit; 2001 do not. */
    const words = 'a'.repeat(1990);
    const fits = await call('post', '/platform/projects', root).send({ name: `Long ${unique()}`, description: `<p><strong><u>${words}</u></strong> <em>123456789</em></p>`, admin: admin() });
    expect(fits.status).toBe(201);
    const tooLong = await call('post', '/platform/projects', root).send({ name: `Long ${unique()}`, description: `<p><strong>${'a'.repeat(2001)}</strong></p>`, admin: admin() });
    expect(tooLong.status).toBe(422);
    expect(errorsOf(tooLong.body)['body.description']).toEqual(['Description must be at most 2000 characters']);

    const emptied = await call('post', '/platform/projects', root).send({ name: `Empty ${unique()}`, description: '<p>&nbsp;</p>', admin: admin() });
    expect(emptied.status).toBe(201);
    expect((await call('get', `/platform/projects/${emptied.body.data.id}`, root)).body.data.description).toBeNull();
  });

  it('cleans the descriptions of a form, its pages and sections, lists and roles', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    const form = await call('post', '/manage/forms', p.token).send({ name: 'Rich form', description: '<p><em>Apply</em><script>x()</script></p>' });
    expect(form.status).toBe(201);
    expect(form.body.data.description).toBe('<p><em>Apply</em></p>');

    const settings = await call('patch', `/manage/forms/${form.body.data.id}/settings`, p.token).send({ description: '<p onclick="x()"><a href="www.example.com">site</a> <a href="https://example.com">ok</a></p>' });
    expect(settings.status).toBe(200);
    /* A link without a scheme is not a link the server can trust: its words stay. */
    expect(settings.body.data.description).toBe('<p><span>site</span> <a href="https://example.com" target="_blank" rel="noopener noreferrer">ok</a></p>');

    const schema = schemaOf(BASIC_FIELDS);
    schema.pages[0]!.description = '<p><strong>Read</strong> first<img src="/api/v1/assets/00000000-0000-0000-0000-000000000000"></p>';
    schema.pages[0]!.sections[0]!.description = '<ul><li>Bring <u>ID</u></li></ul><table><tr><td>cell</td></tr></table>';
    const draft = await call('put', `/manage/forms/${form.body.data.id}/draft`, p.token).send({ schema, revision: form.body.data.draft.revision });
    expect(draft.status).toBe(200);
    const saved = (await call('get', `/manage/forms/${form.body.data.id}`, p.token)).body.data.draft.schema;
    expect(saved.pages[0].description).toBe('<p><strong>Read</strong> first</p>');
    expect(saved.pages[0].sections[0].description).toBe('<ul><li>Bring <u>ID</u></li></ul>cell');

    const list = await call('post', '/manage/masters', p.token).send({ name: 'Colleges', description: '<p><mark class="marker-yellow">Pune</mark> colleges</p>' });
    expect(list.status).toBe(201);
    const lists = (await call('get', '/manage/masters', p.token)).body.data as { id: string; description: string }[];
    expect(lists.find((l) => l.id === list.body.data.id)?.description).toBe('<p><mark class="marker-yellow">Pune</mark> colleges</p>');
  });
});
