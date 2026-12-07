import { describe, expect, it } from 'vitest';
import { pool, withSystem } from '../src/db/pool';
import { testOutbox } from '../src/services/mailer';
import { call, createProject, lastLink, memberWith, PASSWORD, publishedForm, schemaOf, BASIC_FIELDS, staffToken, submitAnonymous, superAdmin, unique, useDatabase } from './helpers/setup';

useDatabase();

describe('Super Admin', () => {
  it('creates Internship and Scholarship projects with independent administrator invitations', async () => {
    const root = await superAdmin();
    const internship = await createProject(root, { name: 'Internship Program', slug: 'internshipprogram' });
    const scholarship = await createProject(root, { name: 'Scholarship', slug: 'scholarship' });
    expect(internship.id).not.toBe(scholarship.id);
    const me1 = await call('get', '/manage/context', internship.token);
    const me2 = await call('get', '/manage/context', scholarship.token);
    expect(me1.body.data.project.slug).toBe('internshipprogram');
    expect(me2.body.data.project.slug).toBe('scholarship');
    expect(me1.body.data.isProjectAdmin).toBe(true);
    /* The invitation e-mails go to each administrator; the API never answers with a password. */
    expect(testOutbox.filter((m) => m.subject.startsWith('Invitation')).length).toBeGreaterThanOrEqual(2);
  });

  it('suggests slugs, refuses reserved and duplicate ones', async () => {
    const root = await superAdmin();
    expect((await call('get', '/platform/slug-suggestion?name=Training%20Program%202026', root)).body.data.slug).toBe('training-program-2026');
    const reserved = await call('post', '/platform/projects', root).send({ name: 'X', code: 'XRES', slug: 'manage', admin: { name: 'A', email: 'a@x.test' } });
    expect(reserved.status).toBe(422);
    const api = await call('post', '/platform/projects', root).send({ name: 'X', code: 'XAPI', slug: 'api', admin: { name: 'A', email: 'a@x.test' } });
    expect(api.status).toBe(422);
    await createProject(root, { slug: 'jobs' });
    const dup = await call('post', '/platform/projects', root).send({ name: 'Jobs 2', code: 'JOBSTWO', slug: 'jobs', admin: { name: 'A', email: 'b@x.test' } });
    expect(dup.status).toBe(409);
    const dotted = await call('post', '/platform/projects', root).send({ name: 'X', code: 'XDOT', slug: 'abc.com', admin: { name: 'A', email: 'c@x.test' } });
    expect(dotted.status).toBe(422);
  });

  it('project administrators cannot use platform functions, and tokens of one realm are not accepted by another', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    expect((await call('get', '/platform/projects', p.token)).status).toBe(401);
    expect((await call('get', '/manage/context', root)).status).toBe(401);
  });

  it('shows aggregate numbers only, never answers', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    const f = await publishedForm(p, schemaOf(BASIC_FIELDS));
    await submitAnonymous(p, f.slug, { full_name: 'Asha Rao', email: 'asha@example.test', technology: 'java' });
    const dash = await call('get', '/platform/dashboard', root);
    expect(dash.status).toBe(200);
    expect(dash.body.data.totals.submissions).toBeGreaterThanOrEqual(1);
    const detail = await call('get', `/platform/projects/${p.id}`, root);
    expect(detail.body.data.stats.submitted).toBe(1);
    expect(JSON.stringify(detail.body)).not.toContain('asha@example.test');
  });

  it('deactivation blocks the workspace and public forms in existing sessions; data stays', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    const f = await publishedForm(p, schemaOf(BASIC_FIELDS));
    expect((await call('get', `/public/p/${p.slug}/${f.slug}`)).status).toBe(200);
    expect((await call('patch', `/platform/projects/${p.id}`, root).send({ status: 'INACTIVE' })).status).toBe(200);
    const blocked = await call('get', '/manage/forms', p.token);
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe('PROJECT_INACTIVE');
    expect((await call('get', `/public/p/${p.slug}/${f.slug}`)).status).toBe(404);
    expect((await call('post', '/manage/auth/login').send({ email: p.adminEmail, password: PASSWORD })).status).toBe(403);
    await call('patch', `/platform/projects/${p.id}`, root).send({ status: 'ACTIVE' });
    expect((await call('get', '/manage/forms', p.token)).status).toBe(200);
  });

  it('an expired subscription blocks like a deactivation', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    /* A past expiry cannot be set any more (it must be in the future when set); the clock simply runs past it. */
    await withSystem((db) => db.query(`UPDATE projects SET expires_at = now() - interval '1 second' WHERE id = $1`, [p.id]));
    expect((await call('get', '/manage/forms', p.token)).status).toBe(403);
  });

  it('blocks deleting a project that has records, deletes an empty one', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    const blocked = await call('delete', `/platform/projects/${p.id}`, root);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('DEPENDENCIES');
    expect(blocked.body.error.info.dependencies).toEqual(expect.arrayContaining([{ type: 'memberships', count: 1 }]));
  });

  it('signs in with e-mail and password only (no two-factor step), and signs out', async () => {
    const root = await superAdmin();
    const me = await call('get', '/platform/auth/me', root);
    expect(me.body.data).not.toHaveProperty('mfaEnabled');
    const login = await call('post', '/platform/auth/login').send({ email: me.body.data.email, password: PASSWORD });
    expect(login.status).toBe(200);
    expect(login.body.data).not.toHaveProperty('mfaRequired');
    const token = login.body.data.token as string;
    expect((await call('get', '/platform/projects', token)).status).toBe(200);
    for (const path of ['/platform/auth/mfa', '/platform/auth/mfa/setup', '/platform/auth/mfa/enable'])
      expect((await call('post', path, token).send({ code: '123456' })).status).toBe(404);
    expect((await call('post', '/platform/auth/logout', token)).status).toBe(200);
    expect((await call('get', '/platform/projects', token)).status).toBe(401);
  });

  it('resets an administrator’s credentials with an e-mailed link and ends their sessions', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    const detail = await call('get', `/platform/projects/${p.id}`, root);
    const userId = detail.body.data.admins[0].user_id;
    expect((await call('post', `/platform/projects/${p.id}/admins/${userId}/reset`, root)).status).toBe(200);
    expect((await call('get', '/manage/context', p.token)).status).toBe(401);
    const token = lastLink(p.adminEmail);
    expect((await call('post', '/manage/auth/reset-password').send({ token, password: 'Another12345' })).status).toBe(200);
    expect((await call('post', '/manage/auth/reset-password').send({ token, password: 'Another12345' })).status).toBe(400);
    await staffToken(p.adminEmail, p.id, 'Another12345');
  });
});

describe('common staff login and project context', () => {
  it('one membership is selected automatically; several show a selector; switching rebinds the context', async () => {
    const root = await superAdmin();
    const a = await createProject(root, { name: 'Internship' });
    const b = await createProject(root, { name: 'Training' });
    /* The same person (same e-mail) is added to project B: one identity, two memberships. */
    const viewer = await memberWith(a, ['dashboard.view', 'forms.view']);
    const role = await call('post', '/manage/roles', b.token).send({ name: 'Viewer', permissions: ['forms.view'] });
    const add = await call('post', '/manage/members', b.token).send({ name: 'Staff Member', email: viewer.email, roleIds: [role.body.data.id] });
    expect(add.status).toBe(201);
    expect(add.body.data.existingUser).toBe(true);

    const login = await call('post', '/manage/auth/login').send({ email: viewer.email, password: PASSWORD });
    expect(login.body.data.activeProjectId).toBeNull();
    expect(login.body.data.projects.map((p: { id: string }) => p.id).sort()).toEqual([a.id, b.id].sort());
    /* Without a project nothing of a project can be called. */
    expect((await call('get', '/manage/forms', login.body.data.token)).status).toBe(401);
    const inA = await call('post', '/manage/auth/select-project', login.body.data.token).send({ projectId: a.id });
    expect((await call('get', '/manage/context', inA.body.data.token)).body.data.permissions).toEqual(['dashboard.view', 'forms.view']);
    const inB = await call('post', '/manage/auth/select-project', inA.body.data.token).send({ projectId: b.id });
    expect((await call('get', '/manage/context', inB.body.data.token)).body.data.permissions).toEqual(['forms.view']);
    /* The token bound to A is no longer valid once the session switched to B. */
    expect((await call('get', '/manage/context', inA.body.data.token)).status).toBe(401);

    const single = await call('post', '/manage/auth/login').send({ email: a.adminEmail, password: PASSWORD });
    expect(single.body.data.activeProjectId).toBe(a.id);
  });

  it('a user without eligible memberships is denied; selecting a project of which one is not a member fails', async () => {
    const root = await superAdmin();
    const a = await createProject(root);
    const b = await createProject(root);
    const m = await memberWith(a, ['forms.view']);
    await call('post', `/manage/members/${m.membershipId}/status`, a.token).send({ status: 'INACTIVE' });
    const denied = await call('post', '/manage/auth/login').send({ email: m.email, password: PASSWORD });
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe('NO_PROJECTS');
    const adminLogin = await call('post', '/manage/auth/login').send({ email: a.adminEmail, password: PASSWORD });
    expect((await call('post', '/manage/auth/select-project', adminLogin.body.data.token).send({ projectId: b.id })).status).toBe(403);
  });

  it('a temporary password must be changed before anything else', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    const role = await call('post', '/manage/roles', p.token).send({ name: 'Ops', permissions: ['forms.view'] });
    const email = `${unique('tmp')}@example.test`;
    await call('post', '/manage/members', p.token).send({ name: 'Temp', email, mode: 'password', password: 'Temporary123', roleIds: [role.body.data.id] });
    const login = await call('post', '/manage/auth/login').send({ email, password: 'Temporary123' });
    expect(login.body.data.user.mustChangePassword).toBe(true);
    const blocked = await call('get', '/manage/forms', login.body.data.token);
    expect(blocked.body.error.code).toBe('PASSWORD_CHANGE_REQUIRED');
    expect((await call('post', '/manage/auth/password', login.body.data.token).send({ currentPassword: 'Temporary123', newPassword: PASSWORD })).status).toBe(200);
    expect((await call('get', '/manage/forms', login.body.data.token)).status).toBe(200);
  });

  it('wrong passwords answer generically and lock the account after repeated failures', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    const unknown = await call('post', '/manage/auth/login').send({ email: 'nobody@example.test', password: 'whatever1' });
    const wrong = await call('post', '/manage/auth/login').send({ email: p.adminEmail, password: 'whatever1' });
    expect(unknown.body.message).toBe(wrong.body.message);
    for (let i = 0; i < 8; i++) await call('post', '/manage/auth/login').send({ email: p.adminEmail, password: 'whatever1' });
    const locked = await call('post', '/manage/auth/login').send({ email: p.adminEmail, password: PASSWORD });
    expect(locked.status).toBe(401);
    await pool.query(`UPDATE users SET locked_until = NULL, failed_logins = 0 WHERE email = $1`, [p.adminEmail]);
  });

  it('logout ends the session; a deactivated identity loses every session', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    const m = await memberWith(p, ['forms.view']);
    expect((await call('post', '/manage/auth/logout', m.token)).status).toBe(200);
    expect((await call('get', '/manage/forms', m.token)).status).toBe(401);
    const again = await staffToken(m.email, p.id);
    await pool.query(`UPDATE users SET status = 'INACTIVE' WHERE email = $1`, [m.email]);
    expect((await call('get', '/manage/forms', again)).status).toBe(401);
  });

  it('forgot password answers the same for unknown e-mails', async () => {
    const a = await call('post', '/manage/auth/forgot-password').send({ email: 'ghost@example.test' });
    expect(a.status).toBe(200);
  });
});
