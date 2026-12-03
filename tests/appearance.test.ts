import { describe, expect, it } from 'vitest';
import { BASIC_FIELDS, call, createProject, memberWith, publishedForm, schemaOf, superAdmin, useDatabase } from './helpers/setup';

useDatabase();

describe('form appearance', () => {
  it('the project sets the look of its forms, a form overrides parts of it, the public page gets the result', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    const f = await publishedForm(p, schemaOf(BASIC_FIELDS), {}, { slug: 'apply' });
    const look = { layout: 'split', headerStyle: 'minimal', pattern: 'waves', fieldStyle: 'filled', choiceStyle: 'cards', buttonShape: 'pill', radius: 20, stepStyle: 'chips', showProgress: false, showHighlights: true, estimatedMinutes: 12, helpText: 'Call **us**', successTitle: 'Thank you!', headerTextColor: '#112233', textColor: '#222222', font: 'montserrat', primaryColor: '#0f766e' };
    expect((await call('put', '/manage/branding', p.token).send(look)).status).toBe(200);
    const formOverride = await call('patch', `/manage/forms/${f.id}/settings`, p.token).send({ branding: { layout: 'wide', showProgress: true, font: null } });
    expect(formOverride.status).toBe(200);
    const page = await call('get', `/public/p/${p.slug}/apply`);
    expect(page.body.data.branding).toMatchObject({ layout: 'wide', showProgress: true, fieldStyle: 'filled', radius: 20, estimatedMinutes: 12, font: 'montserrat', successTitle: 'Thank you!' });
    /* Clearing the override returns to the project's choice. */
    await call('patch', `/manage/forms/${f.id}/settings`, p.token).send({ branding: { layout: null } });
    expect((await call('get', `/public/p/${p.slug}/apply`)).body.data.branding.layout).toBe('split');
  });

  it('refuses anything that is not one of the fixed choices or a valid value', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    const f = await publishedForm(p, schemaOf(BASIC_FIELDS));
    const bad = [{ layout: 'grid' }, { fieldStyle: 'neon' }, { radius: 99 }, { radius: -1 }, { estimatedMinutes: 0 }, { headerTextColor: 'red' }, { textColor: 'url(x)' }, { font: 'Comic Sans' }, { showProgress: 'yes' }, { helpText: 'x'.repeat(2001) }, { css: 'body{}' }];
    for (const b of bad) {
      expect((await call('put', '/manage/branding', p.token).send(b)).status, JSON.stringify(b)).toBe(422);
      expect((await call('patch', `/manage/forms/${f.id}/settings`, p.token).send({ branding: b })).status, JSON.stringify(b)).toBe(422);
    }
    const viewer = await memberWith(p, ['branding.view']);
    expect((await call('put', '/manage/branding', viewer.token).send({ layout: 'card' })).status).toBe(403);
  });
});
