import { describe, expect, it } from 'vitest';
import { anonymousApplication, call, createProject, publishedForm, schemaOf, submitAnonymous, superAdmin, useDatabase } from './helpers/setup';

useDatabase();

/*
 * A unique answer (here the e-mail, unique within the form) is free again while the application that had it is in the
 * trash; restoring that application is refused as long as another one uses the value.
 */
describe('unique answers and the trash', () => {
  it('a trashed application does not block its value; restoring it is refused while the value is taken', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    const f = await publishedForm(
      p,
      schemaOf([
        { id: 'a', key: 'full_name', type: 'text', label: 'Full name', required: true },
        { id: 'b', key: 'email', type: 'email', label: 'Email address', required: true, validation: { unique: 'form' } },
      ]),
    );
    const first = await submitAnonymous(p, f.slug, { full_name: 'Asha Rao', email: 'asha@example.test' });

    /* While the first one is submitted, the e-mail is taken. */
    const copy = await anonymousApplication(p, f.slug);
    await copy.save({ full_name: 'Asha R', email: 'ASHA@example.test ' }, copy.revision);
    const refused = await copy.submit();
    expect(refused.status).toBe(422);
    expect(refused.body.error.details[0].message).toBe('Email address: this value has already been used in another application');

    /* In the trash, it no longer counts: the same e-mail can be submitted again. */
    expect((await call('delete', `/manage/applications/${first.id}`, p.token)).status).toBe(200);
    const again = await copy.submit();
    expect(again.status).toBe(200);
    const second = again.body.data.number as string;

    /* Restoring the first one now would make a duplicate: refused, naming the field and the application that has it. */
    const restore = await call('post', `/manage/applications/${first.id}/restore`, p.token);
    expect(restore.status).toBe(409);
    expect(restore.body.message).toBe(`This application cannot be restored: its “Email address” is now used by ${second}. Change or delete that application first.`);
    expect(restore.body.error.info.taken).toEqual([{ field: 'email', label: 'Email address', takenBy: second }]);
    const trash = await call('get', `/manage/applications?formId=${f.id}&trash=true`, p.token);
    expect(trash.body.data.map((a: { id: string }) => a.id)).toContain(first.id);

    /* Once the other one is in the trash, the first one comes back. */
    expect((await call('delete', `/manage/applications/${copy.id}`, p.token)).status).toBe(200);
    expect((await call('post', `/manage/applications/${first.id}/restore`, p.token)).status).toBe(200);
    const listed = await call('get', `/manage/applications?formId=${f.id}&stage=SUBMITTED`, p.token);
    expect(listed.body.data.map((a: { id: string }) => a.id)).toEqual([first.id]);
  });

  it('a trashed draft is restored whatever its answers', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    const f = await publishedForm(p, schemaOf([{ id: 'b', key: 'email', type: 'email', label: 'Email address', validation: { unique: 'form' } }]));
    await submitAnonymous(p, f.slug, { email: 'ravi@example.test' });
    const draft = await anonymousApplication(p, f.slug);
    await draft.save({ email: 'ravi@example.test' }, draft.revision);
    expect((await call('delete', `/manage/applications/${draft.id}`, p.token)).status).toBe(200);
    expect((await call('post', `/manage/applications/${draft.id}/restore`, p.token)).status).toBe(200);
  });
});
