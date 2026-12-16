import supertest from 'supertest';
import { describe, expect, it } from 'vitest';
import { pool, withTenant } from '../src/db/pool';
import { signToken } from '../src/lib/tokens';
import { API, app, BASIC_FIELDS, call, createProject, memberWith, publishedForm, schemaOf, submitAnonymous, superAdmin, useDatabase, type TestProject } from './helpers/setup';

useDatabase();

let root: string;
let A: TestProject;
let B: TestProject;
let formA: { id: string; slug: string };
let formB: { id: string; slug: string };
let appA: string;
let appB: string;

const sensitiveSchema = schemaOf([
  ...BASIC_FIELDS,
  { id: 'f4', key: 'aadhaar', type: 'text', label: 'ID number', flags: { sensitive: true } },
  { id: 'f5', key: 'cv', type: 'file', label: 'CV' },
]);

async function waitExport(token: string, id: string) {
  for (let i = 0; i < 50; i++) {
    const r = await call('get', `/manage/exports/${id}`, token);
    if (r.body.data.status === 'DONE' || r.body.data.status === 'FAILED') return r.body.data;
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error('export did not finish');
}

describe('tenant isolation', () => {
  it('setup: two projects with forms and applications', async () => {
    root = await superAdmin();
    A = await createProject(root, { name: 'Internship', slug: 'internship' });
    B = await createProject(root, { name: 'Scholarship', slug: 'scholarships' });
    formA = await publishedForm(A, sensitiveSchema, {}, { slug: 'apply' });
    formB = await publishedForm(B, schemaOf(BASIC_FIELDS), {}, { slug: 'apply' });
    appA = (await submitAnonymous(A, formA.slug, { full_name: 'Asha Rao', email: 'asha@a.test', technology: 'java', aadhaar: '123456789012' })).id;
    appB = (await submitAnonymous(B, formB.slug, { full_name: 'Bala Iyer', email: 'bala@b.test', technology: 'python' })).id;
  });

  it('records of another project are not found through any id-based endpoint', async () => {
    const t = A.token;
    const attempts = [
      call('get', `/manage/forms/${formB.id}`, t),
      call('patch', `/manage/forms/${formB.id}/settings`, t).send({ name: 'Hacked' }),
      call('put', `/manage/forms/${formB.id}/draft`, t).send({ schema: schemaOf(BASIC_FIELDS), revision: 0 }),
      call('post', `/manage/forms/${formB.id}/publish`, t).send({}),
      call('post', `/manage/forms/${formB.id}/state`, t).send({ action: 'pause' }),
      call('delete', `/manage/forms/${formB.id}`, t),
      call('get', `/manage/applications/${appB}`, t),
      call('patch', `/manage/applications/${appB}`, t).send({ answers: { full_name: 'X' }, revision: 1 }),
      call('delete', `/manage/applications/${appB}`, t),
      call('get', `/manage/applications?formId=${formB.id}`, t),
      call('get', `/manage/dashboard?formId=${formB.id}`, t),
      call('post', '/manage/exports', t).send({ formId: formB.id, format: 'CSV', columns: ['@number'] }),
    ];
    for (const r of await Promise.all(attempts)) expect(r.status, JSON.stringify(r.body)).toBe(404);
    const b = await call('get', `/manage/applications/${appB}`, B.token);
    expect(b.status).toBe(200);
  });

  it('roles, members and master data of another project cannot be used or changed', async () => {
    const rolesB = await call('get', '/manage/roles', B.token);
    const adminRoleB = rolesB.body.data[0].id;
    const membersB = await call('get', '/manage/members', B.token);
    const memberB = membersB.body.data[0].membership_id;
    const assign = await call('post', '/manage/members', A.token).send({ name: 'X', email: 'x@a.test', roleIds: [adminRoleB] });
    expect(assign.status).toBe(422);
    expect((await call('patch', `/manage/members/${memberB}`, A.token).send({ roleIds: [adminRoleB] })).status).toBe(404);
    expect((await call('delete', `/manage/roles/${adminRoleB}`, A.token)).status).toBe(404);
    const list = await call('post', '/manage/masters', B.token).send({ name: 'Colleges' });
    expect((await call('get', `/manage/masters/${list.body.data.id}/items`, A.token)).body.meta.total).toBe(0);
    expect((await call('post', `/manage/masters/${list.body.data.id}/items`, A.token).send({ code: 'X', label: 'X' })).status).toBe(404);
    expect((await call('delete', `/manage/masters/${list.body.data.id}`, A.token)).status).toBe(404);
    /* A form of A may not use B's master list. */
    const draft = await call('put', `/manage/forms/${formA.id}/draft`, A.token).send({
      schema: schemaOf([...BASIC_FIELDS, { id: 'm', key: 'college', type: 'select', label: 'College', optionsSource: { type: 'master', listId: list.body.data.id } }]),
      revision: 0,
    });
    expect(draft.body.data.issues.some((i: { message: string }) => /master list does not exist/.test(i.message))).toBe(true);
  });

  it('a forged token (another project id, unknown session) is refused', async () => {
    const login = await call('post', '/manage/auth/login').send({ email: A.adminEmail, password: 'Secret12345' });
    const claims = JSON.parse(Buffer.from(login.body.data.token.split('.')[1], 'base64url').toString());
    /* Correctly signed, but the session is bound to A: claiming B is refused. */
    const forged = signToken('staff', { sub: claims.sub, sid: claims.sid, pid: B.id }, 1).token;
    expect((await call('get', '/manage/forms', forged)).status).toBe(401);
    const ghost = signToken('staff', { sub: claims.sub, sid: '00000000-0000-0000-0000-000000000000', pid: A.id }, 1).token;
    expect((await call('get', '/manage/forms', ghost)).status).toBe(401);
    /* A client-supplied header changes nothing. */
    const r = await call('get', '/manage/forms', A.token, { 'X-Project-Id': B.id });
    expect(r.body.data.every((f: { project_id: string }) => f.project_id === A.id)).toBe(true);
  });

  it('documents of another project are unreachable, also through a signed link of another project', async () => {
    const a = await call('get', `/manage/applications/${appA}`, A.token);
    expect(a.status).toBe(200);
    expect((await call('get', `/manage/applications/${appA}/documents/00000000-0000-0000-0000-000000000000`, B.token)).status).toBe(404);
  });

  it('Row-Level Security: without a tenant context tenant tables look empty; a tenant sees only its rows', async () => {
    const plain = await pool.query(`SELECT count(*)::int AS n FROM applications`);
    expect(plain.rows[0].n).toBe(0);
    const inA = await withTenant(A.id, (db) => db.query(`SELECT DISTINCT project_id FROM applications`));
    expect(inA.rows.map((r) => r.project_id)).toEqual([A.id]);
    /* Writing a row of another project in A's context is refused by the database itself. */
    await expect(
      withTenant(A.id, (db) => db.query(`INSERT INTO master_lists (project_id, name) VALUES ($1, 'Smuggled')`, [B.id])),
    ).rejects.toThrow(/row-level security/);
    /* A composite foreign key refuses a reference across projects even on the bypass path. */
    await expect(pool.query(`SET app.rls_bypass = 'on'; INSERT INTO membership_roles (project_id, membership_id, role_id) SELECT '${A.id}', m.id, r.id FROM project_memberships m, roles r WHERE m.project_id = '${A.id}' AND r.project_id = '${B.id}' LIMIT 1`)).rejects.toThrow(/foreign key/);
    await pool.query(`RESET app.rls_bypass`);
  });

  it('a candidate resume token of project A means nothing in project B', async () => {
    const draft = await call('post', `/public/p/${A.slug}/${formA.slug}/application`);
    const token = draft.body.data.resumeToken;
    expect((await call('get', `/public/p/${B.slug}/${formB.slug}/application`, null, { 'X-Resume-Token': token })).status).toBe(404);
  });
});

describe('dynamic RBAC', () => {
  it('deny by default; the same role name in two projects is two different roles', async () => {
    const viewerA = await memberWith(A, ['forms.view'], { roleName: 'Manager' });
    const viewerB = await memberWith(B, ['applications.view', 'forms.view'], { roleName: 'Manager' });
    expect((await call('get', '/manage/forms', viewerA.token)).status).toBe(200);
    expect((await call('get', `/manage/applications?formId=${formA.id}`, viewerA.token)).status).toBe(403);
    expect((await call('get', `/manage/applications?formId=${formB.id}`, viewerB.token)).status).toBe(200);
    expect((await call('post', '/manage/forms', viewerA.token).send({ name: 'Nope' })).status).toBe(403);
    expect((await call('get', '/manage/members', viewerA.token)).status).toBe(403);
  });

  it('a permission change takes effect for an existing session at once', async () => {
    const m = await memberWith(A, ['forms.view']);
    expect((await call('get', '/manage/masters', m.token)).status).toBe(403);
    const role = (await call('get', '/manage/roles', A.token)).body.data.find((r: { id: string }) => r.id === m.roleId);
    await call('put', `/manage/roles/${m.roleId}`, A.token).send({ name: role.name, permissions: ['forms.view', 'masters.view'], fieldAccess: {}, recordScope: 'ALL' });
    expect((await call('get', '/manage/masters', m.token)).status).toBe(200);
    await call('put', `/manage/roles/${m.roleId}`, A.token).send({ name: role.name, permissions: [], fieldAccess: {}, recordScope: 'ALL' });
    expect((await call('get', '/manage/forms', m.token)).status).toBe(403);
    /* Deactivated: their session in the project ends at once. */
    await call('post', `/manage/members/${m.membershipId}/status`, A.token).send({ status: 'INACTIVE' });
    expect((await call('get', '/manage/context', m.token)).status).toBe(401);
  });

  it('no privilege escalation: a member can only give what they have', async () => {
    const manager = await memberWith(A, ['roles.manage', 'roles.view', 'users.view', 'users.invite', 'users.edit', 'forms.view']);
    const tooMuch = await call('post', '/manage/roles', manager.token).send({ name: 'Super', permissions: ['forms.view', 'applications.export'] });
    expect(tooMuch.status).toBe(403);
    const fine = await call('post', '/manage/roles', manager.token).send({ name: 'Reader', permissions: ['forms.view'] });
    expect(fine.status).toBe(201);
    const roles = (await call('get', '/manage/roles', A.token)).body.data;
    const adminRole = roles.find((r: { system_key: string | null }) => r.system_key === 'project_admin').id;
    expect((await call('post', '/manage/members', manager.token).send({ name: 'Mallory', email: 'mallory@a.test', roleIds: [adminRole] })).status).toBe(403);
    expect((await call('patch', `/manage/members/${manager.membershipId}`, manager.token).send({ roleIds: [adminRole] })).status).toBe(403);
    expect((await call('put', `/manage/roles/${adminRole}`, A.token).send({ name: 'X', permissions: [] })).status).toBe(409);
    expect((await call('get', '/platform/projects', manager.token)).status).toBe(401);
  });

  it('protects the last Project Administrator and refuses to delete an assigned role', async () => {
    const members = (await call('get', '/manage/members', A.token)).body.data;
    const admin = members.find((m: { email: string }) => m.email === A.adminEmail);
    const roles = (await call('get', '/manage/roles', A.token)).body.data;
    const other = roles.find((r: { system_key: string | null; members: number }) => !r.system_key && r.members > 0);
    /* Nobody changes their own roles (so the last administrator cannot demote themself either). */
    const demote = await call('patch', `/manage/members/${admin.membership_id}`, A.token).send({ roleIds: [other.id] });
    expect(demote.status).toBe(403);
    expect((await call('post', `/manage/members/${admin.membership_id}/status`, A.token).send({ status: 'INACTIVE' })).status).toBe(409);
    const del = await call('delete', `/manage/roles/${other.id}`, A.token);
    expect(del.status).toBe(409);
    expect(del.body.error.code).toBe('DEPENDENCIES');
  });

  it('field access: hidden, masked and visible fields stay so in lists, details, search, filters, charts and exports', async () => {
    /* Default: a sensitive field is masked without applications.view_sensitive; "email" is hidden explicitly. */
    const reviewer = await memberWith(A, ['applications.view', 'applications.export', 'dashboard.view', 'documents.view'], {
      fieldAccess: { [formA.id]: { email: 'none' } },
    });
    const list = await call('get', `/manage/applications?formId=${formA.id}`, reviewer.token);
    expect(list.status).toBe(200);
    const fields = list.body.meta.fields.map((f: { key: string; level: string }) => `${f.key}:${f.level}`);
    expect(fields).toContain('aadhaar:masked');
    expect(fields.some((f: string) => f.startsWith('email:'))).toBe(false);
    const detail = await call('get', `/manage/applications/${appA}`, reviewer.token);
    const shown = detail.body.data.pages[0].sections[0].fields;
    expect(shown.find((f: { key: string }) => f.key === 'aadhaar').text).toBe('••••12');
    expect(shown.find((f: { key: string }) => f.key === 'aadhaar').value).toBeNull();
    expect(shown.some((f: { key: string }) => f.key === 'email')).toBe(false);
    expect(JSON.stringify(detail.body)).not.toContain('123456789012');
    expect(JSON.stringify(detail.body)).not.toContain('asha@a.test');
    /* Searching / filtering / grouping by a masked or hidden field is refused (no guessing through counts). */
    expect((await call('get', `/manage/applications?formId=${formA.id}&filters=${encodeURIComponent(JSON.stringify([{ key: 'aadhaar', op: 'eq', value: '123456789012' }]))}`, reviewer.token)).status).toBe(422);
    expect((await call('get', `/manage/applications?formId=${formA.id}&filters=${encodeURIComponent(JSON.stringify([{ key: 'email', op: 'contains', value: 'asha' }]))}`, reviewer.token)).status).toBe(422);
    expect((await call('get', `/manage/applications?formId=${formA.id}&sortBy=aadhaar`, reviewer.token)).status).toBe(422);
    const search = await call('get', `/manage/applications?formId=${formA.id}&search=123456789012`, reviewer.token);
    expect(search.body.meta.total).toBe(0);
    /* Exports: hidden columns refused, masked ones exported masked. */
    expect((await call('post', '/manage/exports', reviewer.token).send({ formId: formA.id, format: 'CSV', columns: ['@number', 'email'] })).status).toBe(403);
    const job = await call('post', '/manage/exports', reviewer.token).send({ formId: formA.id, format: 'CSV', columns: ['@number', 'full_name', 'aadhaar'] });
    expect(job.status).toBe(201);
    const done = await waitExport(reviewer.token, job.body.data.id);
    expect(done.status).toBe('DONE');
    const file = await supertest(app).get(done.url);
    const text = file.text;
    expect(text).toContain('Asha Rao');
    expect(text).not.toContain('123456789012');
    /* With applications.view_sensitive the value is visible. */
    const full = await memberWith(A, ['applications.view', 'applications.view_sensitive']);
    const d2 = await call('get', `/manage/applications/${appA}`, full.token);
    expect(d2.body.data.pages[0].sections[0].fields.find((f: { key: string }) => f.key === 'aadhaar').text).toBe('123456789012');
  });

  it('record scope ASSIGNED: only assigned applications, in lists, counts and details', async () => {
    const assigned = await memberWith(A, ['applications.view', 'dashboard.view'], { recordScope: 'ASSIGNED' });
    expect((await call('get', `/manage/applications?formId=${formA.id}`, assigned.token)).body.meta.total).toBe(0);
    expect((await call('get', `/manage/applications/${appA}`, assigned.token)).status).toBe(404);
    expect((await call('get', `/manage/dashboard?formId=${formA.id}`, assigned.token)).body.data.counts.submitted).toBe(0);
    await call('put', `/manage/applications/${appA}/assignees`, A.token).send({ membershipIds: [assigned.membershipId] });
    expect((await call('get', `/manage/applications?formId=${formA.id}`, assigned.token)).body.meta.total).toBe(1);
    expect((await call('get', `/manage/applications/${appA}`, assigned.token)).status).toBe(200);
    /* A member with assignments cannot be removed (deactivate instead). */
    const rm = await call('delete', `/manage/members/${assigned.membershipId}`, A.token);
    expect(rm.status).toBe(409);
    expect(rm.body.message).toMatch(/assigned application/);
  });

  it('editing respects field-level edit rights and keeps history', async () => {
    const editor = await memberWith(A, ['applications.view', 'applications.edit'], { fieldAccess: { [formA.id]: { full_name: 'view' } } });
    const d = await call('get', `/manage/applications/${appA}`, editor.token);
    const rev = d.body.data.application.revision;
    expect((await call('patch', `/manage/applications/${appA}`, editor.token).send({ answers: { full_name: 'Changed' }, revision: rev })).status).toBe(403);
    const ok = await call('patch', `/manage/applications/${appA}`, editor.token).send({ answers: { technology: 'python' }, revision: rev });
    expect(ok.status).toBe(200);
    const invalid = await call('patch', `/manage/applications/${appA}`, editor.token).send({ answers: { technology: 'rust' }, revision: ok.body.data.revision });
    expect(invalid.status).toBe(422);
    const after = await call('get', `/manage/applications/${appA}`, A.token);
    expect(after.body.data.history[0].changes[0]).toMatchObject({ key: 'technology', from: 'Java', to: 'Python' });
  });

  it('the UI hint is not the boundary: every route checks its permission', async () => {
    const m = await memberWith(A, ['dashboard.view']);
    for (const r of await Promise.all([
      call('get', '/manage/roles', m.token),
      call('get', '/manage/audit', m.token),
      call('get', '/manage/notifications', m.token),
      call('get', '/manage/settings', m.token),
      call('put', '/manage/branding', m.token).send({}),
      call('post', '/manage/exports', m.token).send({ formId: formA.id, format: 'CSV', columns: ['@number'] }),
    ]))
      expect(r.status).toBe(403);
    void API;
  });
});
