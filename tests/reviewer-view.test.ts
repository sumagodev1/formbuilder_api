import { describe, expect, it } from 'vitest';
import { BASIC_FIELDS, call, createProject, memberWith, publishedForm, schemaOf, submitAnonymous, superAdmin, unique, useDatabase, type TestProject } from './helpers/setup';

useDatabase();

/*
 * What the people who review applications see: the history of an application says what changed in words, and a role that
 * may see applications but not the form builder still finds the forms it may work on.
 */
let p: TestProject;
const project = async () => (p ??= await createProject(await superAdmin()));
const newForm = () => publishedForm(p, schemaOf(BASIC_FIELDS), {}, { slug: unique('reviewer-') });

describe('history of an application', () => {
  const apply = async () => (await submitAnonymous(p, (await newForm()).slug, { full_name: 'Asha', email: 'asha@example.test', technology: 'java' })).id as string;
  const history = async (id: string) => (await call('get', `/manage/applications/${id}`, p.token)).body.data.history as { kind: string; changes: { key: string; label: string; from?: string | null; to?: string | null }[] }[];

  it('names the review statuses a change went from and to', async () => {
    await project();
    const id = await apply();
    for (const reviewStatus of ['Shortlisted', 'Accepted', null]) expect((await call('post', `/manage/applications/${id}/status`, p.token).send({ reviewStatus })).status).toBe(200);
    expect((await history(id)).filter((h) => h.kind === 'STATUS').map((h) => h.changes)).toEqual([
      [{ key: '@review', label: 'Review status', from: 'Accepted', to: 'New' }],
      [{ key: '@review', label: 'Review status', from: 'Shortlisted', to: 'Accepted' }],
      [{ key: '@review', label: 'Review status', from: 'New', to: 'Shortlisted' }],
    ]);
  });

  it('names the members an application was assigned to, before and after', async () => {
    await project();
    const id = await apply();
    const amit = await memberWith(p, ['applications.view']);
    const neha = await memberWith(p, ['applications.view']);
    const members = (await call('get', '/manage/members', p.token)).body.data as { membership_id: string }[];
    expect(members.map((m) => m.membership_id)).toEqual(expect.arrayContaining([amit.membershipId, neha.membershipId]));
    const assign = (membershipIds: string[]) => call('put', `/manage/applications/${id}/assignees`, p.token).send({ membershipIds });
    expect((await assign([amit.membershipId])).status).toBe(200);
    expect((await assign([amit.membershipId, neha.membershipId])).status).toBe(200);
    /* The same members again: nothing changed, nothing is written. */
    expect((await assign([neha.membershipId, amit.membershipId])).status).toBe(200);
    expect((await assign([])).status).toBe(200);
    const one = 'Staff Member';
    const two = 'Staff Member, Staff Member';
    expect((await history(id)).filter((h) => h.kind === 'ASSIGNED').map((h) => h.changes)).toEqual([
      [{ key: '@assignee', label: 'Assigned to', from: two, to: null }],
      [{ key: '@assignee', label: 'Assigned to', from: one, to: two }],
      [{ key: '@assignee', label: 'Assigned to', from: null, to: one }],
    ]);
    /* A member who has left the project since is still somebody. */
    expect((await call('delete', `/manage/members/${amit.membershipId}`, p.token)).status).toBe(200);
    expect((await history(id)).filter((h) => h.kind === 'ASSIGNED').at(-1)!.changes[0]).toMatchObject({ from: null, to: 'Former member' });
  });
});

describe('the forms list of a role without “forms: view”', () => {
  it('names the forms whose applications it may see, and nothing of their settings', async () => {
    await project();
    const a = await newForm();
    const b = await newForm();
    const reviewer = await memberWith(p, ['applications.view', 'dashboard.view']);
    const list = await call('get', '/manage/forms', reviewer.token);
    expect(list.status).toBe(200);
    const mine = list.body.data.find((f: { id: string }) => f.id === a.id);
    expect(Object.keys(mine).sort()).toEqual(['id', 'is_default', 'lifecycle', 'name', 'published_no', 'slug', 'state']);
    expect(mine).toMatchObject({ slug: a.slug, state: 'PUBLISHED', lifecycle: 'OPEN', published_no: 1 });
    /* Only the list: the builder, the versions and changes stay refused. */
    for (const path of ['', '/versions', '/preview']) expect((await call('get', `/manage/forms/${a.id}${path}`, reviewer.token)).status).toBe(403);
    expect((await call('post', `/manage/forms/${a.id}/state`, reviewer.token).send({ action: 'close' })).status).toBe(403);

    /* Limited to one form: the others are not even named. */
    const role = (await call('get', '/manage/roles', p.token)).body.data.find((r: { id: string }) => r.id === reviewer.roleId);
    expect((await call('put', `/manage/roles/${role.id}`, p.token).send({ name: role.name, permissions: role.permissions, formIds: [b.id] })).status).toBe(200);
    expect((await call('get', '/manage/forms', reviewer.token)).body.data.map((f: { id: string }) => f.id)).toEqual([b.id]);
  });

  it('stays whole with “forms: view”, and refused without either permission', async () => {
    await project();
    const f = await newForm();
    const builder = await memberWith(p, ['forms.view']);
    const full = (await call('get', '/manage/forms', builder.token)).body.data.find((x: { id: string }) => x.id === f.id);
    expect(full).toMatchObject({ auth_mode: 'ANONYMOUS', submitted_count: 0, timezone: expect.any(String), public_url: expect.any(String) });
    const other = await memberWith(p, ['dashboard.view', 'reports.view']);
    expect((await call('get', '/manage/forms', other.token)).status).toBe(403);
  });
});
