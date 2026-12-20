import { describe, expect, it, onTestFinished } from 'vitest';
import { pool } from '../src/db/pool';
import { fromBase32, hotp, timeStep } from '../src/lib/totp';
import { call, createProject, lastLink, memberWith, PASSWORD, staffToken, superAdmin, unique, useDatabase } from './helpers/setup';

useDatabase();

/* A code of the authenticator app: `ahead` steps after now (each code works once). */
const totp = (secret: string, ahead = 0) => hotp(fromBase32(secret), timeStep() + ahead);

/* Turns two-factor authentication on for a signed-in staff user; returns the secret and the recovery codes. */
async function enableMfa(token: string) {
  const setup = await call('post', '/manage/auth/mfa/setup', token);
  expect(setup.status).toBe(200);
  expect(setup.body.data.otpauthUrl).toMatch(/^otpauth:\/\/totp\//);
  const secret = setup.body.data.secret as string;
  const on = await call('post', '/manage/auth/mfa/enable', token).send({ code: totp(secret) });
  expect(on.status).toBe(200);
  return { secret, recoveryCodes: on.body.data.recoveryCodes as string[] };
}

const isAlive = async (token: string) => (await call('get', '/manage/auth/me', token)).status === 200;

describe('Google Authenticator (TOTP) two-factor authentication', () => {
  it('asks for a code after the password, refuses wrong and replayed codes, accepts each recovery code once', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    const { secret, recoveryCodes } = await enableMfa(p.token);
    expect(recoveryCodes).toHaveLength(10);

    const login = await call('post', '/manage/auth/login').send({ email: p.adminEmail, password: PASSWORD });
    expect(login.status).toBe(200);
    expect(login.body.data.mfa).toBe('verify');
    /* No session before the code. */
    expect(login.body.data.token).toBeUndefined();
    const ticket = login.body.data.ticket as string;

    const wrong = await call('post', '/manage/auth/mfa/verify').send({ ticket, code: '000000' === totp(secret, 1) ? '111111' : '000000' });
    expect(wrong.status).toBe(422);
    const code = totp(secret, 1);
    const ok = await call('post', '/manage/auth/mfa/verify').send({ ticket, code });
    expect(ok.status).toBe(200);
    expect(ok.body.data.token).toBeTruthy();
    /* The same code cannot be used twice. */
    const replay = await call('post', '/manage/auth/mfa/verify').send({ ticket, code });
    expect(replay.status).toBe(422);

    const byRecovery = await call('post', '/manage/auth/mfa/verify').send({ ticket, code: recoveryCodes[0]!.toLowerCase() });
    expect(byRecovery.status).toBe(200);
    expect((await call('post', '/manage/auth/mfa/verify').send({ ticket, code: recoveryCodes[0] })).status).toBe(422);
    expect((await call('get', '/manage/auth/mfa', byRecovery.body.data.token)).body.data).toMatchObject({ enabled: true, recoveryCodesLeft: 9, required: false });

    /* A ticket is not a session, and a ticket of one purpose is not one of the other. */
    expect((await call('get', '/manage/auth/me', ticket)).status).toBe(401);
    expect((await call('post', '/manage/auth/mfa/setup/start').send({ ticket })).status).toBe(401);

    /* Off again with the password and a code (here a recovery code); the sign-in is one step again. */
    const off = await call('post', '/manage/auth/mfa/disable', ok.body.data.token).send({ password: PASSWORD, code: recoveryCodes[1] });
    expect(off.status).toBe(200);
    expect((await call('post', '/manage/auth/login').send({ email: p.adminEmail, password: PASSWORD })).body.data.token).toBeTruthy();

    const log = await call('get', '/platform/security-log?kind=two_factor', root);
    const actions = log.body.data.map((e: { action: string }) => e.action);
    expect(actions).toEqual(expect.arrayContaining(['staff.mfa_enabled', 'staff.mfa_failed', 'staff.recovery_code_used', 'staff.mfa_disabled']));
  });

  it('when the Super Admin requires it, Project Administrators set it up right after the password; members do not', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    const member = await memberWith(p, ['forms.view']);
    const set = await call('put', '/platform/security-settings', root).send({ requireAdminMfa: true });
    expect(set.status).toBe(200);
    onTestFinished(async () => {
      await call('put', '/platform/security-settings', root).send({ requireAdminMfa: false });
    });
    expect(set.body.data.requireAdminMfa).toBe(true);

    const login = await call('post', '/manage/auth/login').send({ email: p.adminEmail, password: PASSWORD });
    expect(login.body.data.mfa).toBe('setup');
    const ticket = login.body.data.ticket as string;
    /* A setup ticket cannot be used for the code step. */
    expect((await call('post', '/manage/auth/mfa/verify').send({ ticket, code: '123456' })).status).toBe(401);
    const start = await call('post', '/manage/auth/mfa/setup/start').send({ ticket });
    expect(start.status).toBe(200);
    const bad = await call('post', '/manage/auth/mfa/setup/finish').send({ ticket, code: '12345x' });
    expect(bad.status).toBe(422);
    const done = await call('post', '/manage/auth/mfa/setup/finish').send({ ticket, code: totp(start.body.data.secret) });
    expect(done.status).toBe(200);
    expect(done.body.data.token).toBeTruthy();
    expect(done.body.data.recoveryCodes).toHaveLength(10);
    /* Required: it cannot be turned off. */
    const off = await call('post', '/manage/auth/mfa/disable', done.body.data.token).send({ password: PASSWORD, code: done.body.data.recoveryCodes[0] });
    expect(off.status).toBe(403);

    /* A member who is not a Project Administrator signs in with the password alone. */
    const m = await call('post', '/manage/auth/login').send({ email: member.email, password: PASSWORD });
    expect(m.body.data.token).toBeTruthy();

    /* The Super Admin resets it (with their own password): signed out, and asked to set it up again. */
    const admins = await call('get', `/platform/project-admins?search=${encodeURIComponent(p.adminEmail)}`, root);
    const id = admins.body.data[0].id as string;
    expect(admins.body.data[0].mfa_enabled).toBe(true);
    expect((await call('post', `/platform/project-admins/${id}/mfa/reset`, root).send({ password: 'not-mine-1' })).status).toBe(422);
    const reset = await call('post', `/platform/project-admins/${id}/mfa/reset`, root).send({ password: PASSWORD });
    expect(reset.status).toBe(200);
    expect(reset.body.data.mfa_enabled).toBe(false);
    expect(await isAlive(done.body.data.token)).toBe(false);
    expect((await call('post', '/manage/auth/login').send({ email: p.adminEmail, password: PASSWORD })).body.data.mfa).toBe('setup');
  });

  it('keeps the secret encrypted at rest and never returns it after the setup', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    const { secret } = await enableMfa(p.token);
    const row = (await pool.query(`SELECT mfa_secret_enc, mfa_pending_enc FROM users WHERE email = $1`, [p.adminEmail])).rows[0];
    expect(row.mfa_pending_enc).toBeNull();
    expect(Buffer.from(row.mfa_secret_enc).toString('latin1')).not.toContain(secret);
    const codes = (await pool.query(`SELECT code_hash FROM user_recovery_codes c JOIN users u ON u.id = c.user_id WHERE u.email = $1`, [p.adminEmail])).rows;
    expect(codes).toHaveLength(10);
    const detail = await call('get', `/platform/project-admins?search=${encodeURIComponent(p.adminEmail)}`, root);
    expect(JSON.stringify(detail.body)).not.toContain(secret);
  });
});

describe('Admin roles (the Super Admin limits what a Project Administrator can do)', () => {
  it('a limited administrator is refused what the role leaves out, in the API and in the context', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    const perms = await call('get', '/platform/admin-permissions', root);
    expect(perms.body.data.groups.map((g: { title: string }) => g.title)).toEqual(['Project management', 'User management', 'Project operations', 'Security & administration']);

    const role = await call('post', '/platform/admin-roles', root).send({ name: 'Forms only', permissions: ['dashboard.view', 'forms.view', 'forms.edit', 'users.view'] });
    expect(role.status).toBe(201);
    expect((await call('post', '/platform/admin-roles', root).send({ name: 'forms ONLY', permissions: ['forms.view'] })).status).toBe(409);
    expect((await call('post', '/platform/admin-roles', root).send({ name: 'Full access', permissions: ['forms.view'] })).status).toBe(409);
    expect((await call('post', '/platform/admin-roles', root).send({ name: 'Bad', permissions: ['forms.fly'] })).status).toBe(422);

    const admins = await call('get', `/platform/project-admins?search=${encodeURIComponent(p.adminEmail)}`, root);
    const id = admins.body.data[0].id as string;
    expect(admins.body.data[0].admin_role_name).toBe('Full access');
    const set = await call('patch', `/platform/project-admins/${id}`, root).send({ roleId: role.body.data.id });
    expect(set.status).toBe(200);
    expect(set.body.data.admin_role_name).toBe('Forms only');

    /* Effective at once, in the session already open. */
    const ctx = await call('get', '/manage/context', p.token);
    expect(ctx.body.data.isProjectAdmin).toBe(true);
    expect(ctx.body.data.adminLimited).toBe(true);
    expect(ctx.body.data.permissions).toEqual(['dashboard.view', 'forms.edit', 'forms.view', 'users.view']);
    expect((await call('get', '/manage/forms', p.token)).status).toBe(200);
    expect((await call('get', '/manage/masters', p.token)).status).toBe(403);
    expect((await call('get', '/manage/settings', p.token)).status).toBe(403);
    expect((await call('post', '/manage/roles', p.token).send({ name: 'Mine', permissions: ['forms.view'], fieldAccess: {}, recordScope: 'ALL' })).status).toBe(403);

    /* Back to Full access: everything again. */
    await call('patch', `/platform/project-admins/${id}`, root).send({ roleId: null });
    expect((await call('get', '/manage/masters', p.token)).status).toBe(200);

    /* A role in use cannot be deleted; the list counts who has it. */
    await call('patch', `/platform/project-admins/${id}`, root).send({ roleId: role.body.data.id });
    const roles = await call('get', '/platform/admin-roles', root);
    expect(roles.body.data[0]).toMatchObject({ id: null, name: 'Full access', system: true });
    expect(roles.body.data.find((r: { id: string }) => r.id === role.body.data.id).admins).toBe(1);
    expect((await call('delete', `/platform/admin-roles/${role.body.data.id}`, root)).status).toBe(409);
    const edit = await call('put', `/platform/admin-roles/${role.body.data.id}`, root).send({ name: 'Forms and apps', permissions: ['forms.view', 'masters.view'] });
    expect(edit.status).toBe(200);
    expect((await call('get', '/manage/masters', p.token)).status).toBe(200);
    expect((await call('get', '/manage/members', p.token)).status).toBe(403);
    await call('patch', `/platform/project-admins/${id}`, root).send({ roleId: null });
    expect((await call('delete', `/platform/admin-roles/${role.body.data.id}`, root)).status).toBe(200);

    const log = await call('get', '/platform/security-log?kind=roles', root);
    expect(log.body.data.map((e: { action: string }) => e.action)).toEqual(expect.arrayContaining(['admin_role.created', 'admin_role.updated', 'admin_role.deleted', 'project.admin_role_changed']));
  });

  it('a limited administrator cannot raise anyone (or themself) to Project Administrator, nor change their own roles', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    const member = await memberWith(p, ['forms.view']);
    const role = await call('post', '/platform/admin-roles', root).send({ name: unique('Team lead '), permissions: ['users.view', 'users.edit', 'users.invite', 'roles.view', 'roles.manage'] });
    const admins = await call('get', `/platform/project-admins?search=${encodeURIComponent(p.adminEmail)}`, root);
    await call('patch', `/platform/project-admins/${admins.body.data[0].id}`, root).send({ roleId: role.body.data.id });

    const roles = await call('get', '/manage/roles', p.token);
    const adminRole = roles.body.data.find((r: { systemKey: string | null; system_key?: string }) => (r.systemKey ?? r.system_key) === 'project_admin');
    expect(adminRole).toBeTruthy();
    const raise = await call('patch', `/manage/members/${member.membershipId}`, p.token).send({ roleIds: [adminRole.id] });
    expect(raise.status).toBe(403);
    const invite = await call('post', '/manage/members', p.token).send({ name: 'New Admin', email: `${unique('na')}@example.test`, mode: 'invite', roleIds: [adminRole.id] });
    expect(invite.status).toBe(403);

    const ctx = await call('get', '/manage/context', p.token);
    const self = await call('patch', `/manage/members/${ctx.body.data.membershipId}`, p.token).send({ roleIds: [member.roleId] });
    expect(self.status).toBe(403);
    /* A role with a permission the administrator lacks cannot be given either. */
    const wide = await call('post', '/manage/roles', p.token).send({ name: 'Wide', permissions: ['settings.edit'], fieldAccess: {}, recordScope: 'ALL' });
    expect(wide.status).toBe(403);
  });
});

describe('Full access (the built-in admin role) can be changed', () => {
  const MASTERS = ['masters.view', 'masters.create', 'masters.edit', 'masters.delete'];
  const roleList = async (root: string) => (await call('get', '/platform/admin-roles', root)).body.data as { id: string | null; permissions: string[]; withheld?: string[] }[];

  it('takes permissions from every administrator with Full access at once, and gives them back', async () => {
    const root = await superAdmin();
    const a = await createProject(root);
    const b = await createProject(root);
    /* A member who is no administrator, and an administrator with an admin role of their own: neither has Full access. */
    const member = await memberWith(a, ['masters.view']);
    const other = await call('post', '/platform/admin-roles', root).send({ name: unique('Masters '), permissions: ['masters.view'] });
    const bId = (await call('get', `/platform/project-admins?search=${encodeURIComponent(b.adminEmail)}`, root)).body.data[0].id as string;
    await call('patch', `/platform/project-admins/${bId}`, root).send({ roleId: other.body.data.id });

    const full = (await roleList(root))[0]!;
    expect(full).toMatchObject({ id: null, name: 'Full access', system: true, withheld: [] });
    const all = full.permissions;
    onTestFinished(async () => {
      await pool.query('DELETE FROM full_access_settings');
    });

    const put = (permissions: string[], token = root) => call('put', '/platform/admin-roles/full', token).send({ permissions });
    expect((await put([])).status).toBe(422);
    expect((await put(['forms.fly'])).status).toBe(422);
    expect((await put(all, a.token)).status).toBe(401);
    expect((await call('put', '/platform/admin-roles/full', root).send({ name: 'Mine', permissions: all })).status).toBe(422);
    expect((await put(all)).body.message).toBe('Nothing changed');
    expect((await call('get', '/manage/masters', a.token)).status).toBe(200);

    expect((await put(all.filter((k) => !MASTERS.includes(k)))).status).toBe(200);
    const now = (await roleList(root))[0]!;
    expect(now.withheld).toEqual(MASTERS);
    expect(now.permissions).toHaveLength(all.length - 4);

    /* The session already open, and an administrator created afterwards. */
    expect((await call('get', '/manage/masters', a.token)).status).toBe(403);
    expect((await call('get', '/manage/forms', a.token)).status).toBe(200);
    const ctx = await call('get', '/manage/context', a.token);
    expect(ctx.body.data).toMatchObject({ isProjectAdmin: true, adminLimited: false, adminWithheld: MASTERS });
    expect(ctx.body.data.permissions).not.toContain('masters.view');
    const c = await createProject(root);
    expect((await call('get', '/manage/masters', c.token)).status).toBe(403);
    /* Those without Full access keep what their roles give. */
    expect((await call('get', '/manage/masters', member.token)).status).toBe(200);
    expect((await call('get', '/manage/masters', b.token)).status).toBe(200);

    expect((await put(all)).status).toBe(200);
    expect((await call('get', '/manage/masters', a.token)).status).toBe(200);
    expect((await call('get', '/manage/context', a.token)).body.data.adminWithheld).toEqual([]);

    const log = (await call('get', '/platform/security-log?kind=roles', root)).body.data as { action: string; details: { name: string; added: string[]; removed: string[] } }[];
    const mine = log.filter((e) => e.action === 'admin_role.updated' && e.details.name === 'Full access').map((e) => e.details);
    expect(mine).toEqual([
      { name: 'Full access', added: MASTERS, removed: [] },
      { name: 'Full access', added: [], removed: MASTERS },
    ]);
  });

  it('cannot be got around: what was taken out cannot be granted, while administrators still manage each other', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    const member = await memberWith(p, ['forms.view']);
    const lists = await call('post', '/manage/roles', p.token).send({ name: unique('Lists '), permissions: ['masters.view'], fieldAccess: {}, recordScope: 'ALL' });
    expect(lists.status).toBe(201);
    const all = (await roleList(root))[0]!.permissions;
    onTestFinished(async () => {
      await pool.query('DELETE FROM full_access_settings');
    });
    expect((await call('put', '/platform/admin-roles/full', root).send({ permissions: all.filter((k) => !MASTERS.includes(k)) })).status).toBe(200);

    const role = (permissions: string[]) => call('post', '/manage/roles', p.token).send({ name: unique('R '), permissions, fieldAccess: {}, recordScope: 'ALL' });
    expect((await role(['forms.view', 'masters.edit'])).status).toBe(403);
    expect((await role(['forms.view', 'forms.edit'])).status).toBe(201);
    /* Nor through a role that has it already. */
    expect((await call('patch', `/manage/members/${member.membershipId}`, p.token).send({ roleIds: [lists.body.data.id] })).status).toBe(403);
    expect((await call('post', '/manage/members', p.token).send({ name: 'Second Self', email: `${unique('two')}@example.test`, mode: 'invite', roleIds: [lists.body.data.id] })).status).toBe(403);

    /* Making someone a Project Administrator stays possible: they get the same limits. */
    const admin = ((await call('get', '/manage/roles', p.token)).body.data as { id: string; system_key: string | null }[]).find((r) => r.system_key === 'project_admin')!;
    expect((await call('patch', `/manage/members/${member.membershipId}`, p.token).send({ roleIds: [admin.id, member.roleId] })).status).toBe(200);
    expect((await call('get', '/manage/settings', member.token)).status).toBe(200);
    expect((await call('get', '/manage/masters', member.token)).status).toBe(403);
  });
});

describe('Project Admin accounts', () => {
  it('creates an administrator of several projects with a role; lists, filters and pages them', async () => {
    const root = await superAdmin();
    const a = await createProject(root);
    const b = await createProject(root);
    const role = await call('post', '/platform/admin-roles', root).send({ name: unique('Viewer '), permissions: ['forms.view'] });
    const email = `${unique('pa')}@example.test`;
    const c = await call('post', '/platform/project-admins', root).send({ name: 'Priya Admin', email, mode: 'password', password: 'Temporary123', projectIds: [a.id, b.id], roleId: role.body.data.id });
    expect(c.status).toBe(201);
    expect(c.body.data.existingUser).toBe(false);
    const id = c.body.data.userId as string;

    const detail = await call('get', `/platform/project-admins/${id}`, root);
    expect(detail.body.data.projects.map((x: { id: string }) => x.id).sort()).toEqual([a.id, b.id].sort());
    expect(detail.body.data).toMatchObject({ admin_role_name: expect.stringMatching(/^Viewer /), must_change_password: true, status: 'ACTIVE' });
    expect(JSON.stringify(detail.body)).not.toMatch(/password_hash|Temporary123/);

    const byRole = await call('get', `/platform/project-admins?roleId=${role.body.data.id}`, root);
    expect(byRole.body.data.map((x: { id: string }) => x.id)).toEqual([id]);
    const full = await call('get', '/platform/project-admins?roleId=full', root);
    expect(full.body.data.map((x: { id: string }) => x.id)).not.toContain(id);
    const byProject = await call('get', `/platform/project-admins?projectId=${b.id}&limit=1&sortBy=name`, root);
    expect(byProject.body.meta.total).toBe(2);
    expect(byProject.body.data).toHaveLength(1);
    expect((await call('get', `/platform/project-admins?search=${encodeURIComponent('Priya')}`, root)).body.data[0].id).toBe(id);
    /* An existing account is linked, not duplicated. */
    const again = await call('post', '/platform/project-admins', root).send({ name: 'Priya Admin', email, mode: 'invite', projectIds: [a.id] });
    expect(again.status).toBe(409);
    /* Members who are not Project Administrators are not listed. */
    const member = await memberWith(a, ['forms.view']);
    expect((await call('get', `/platform/project-admins?search=${encodeURIComponent(member.email)}`, root)).body.data).toHaveLength(0);
    expect((await call('get', `/platform/project-admins/${member.userId}`, root)).status).toBe(404);
    /* Not for Project Administrators. */
    expect((await call('get', '/platform/project-admins', a.token)).status).toBe(401);
  });

  it('suspends, deactivates, locks and reactivates accounts; each ends the sessions at once', async () => {
    const root = await superAdmin();
    const a = await createProject(root);
    const b = await createProject(root);
    const email = `${unique('pa')}@example.test`;
    const c = await call('post', '/platform/project-admins', root).send({ name: 'Second Admin', email, mode: 'password', password: 'Temporary123', projectIds: [a.id] });
    const id = c.body.data.userId as string;
    const first = await call('post', '/manage/auth/login').send({ email, password: 'Temporary123' });
    await call('post', '/manage/auth/password', first.body.data.token).send({ currentPassword: 'Temporary123', newPassword: PASSWORD });
    const token = await staffToken(email, a.id);

    const suspend = await call('post', `/platform/project-admins/${id}/status`, root).send({ status: 'SUSPENDED', reason: 'Under review' });
    expect(suspend.status).toBe(200);
    expect(suspend.body.data).toMatchObject({ status: 'SUSPENDED', status_reason: 'Under review', withoutAdmin: [] });
    expect(await isAlive(token)).toBe(false);
    expect((await call('post', '/manage/auth/login').send({ email, password: PASSWORD })).status).toBe(401);
    expect((await call('post', `/platform/project-admins/${id}/status`, root).send({ status: 'ACTIVE' })).body.data.status).toBe('ACTIVE');

    const token2 = await staffToken(email, a.id);
    const lock = await call('post', `/platform/project-admins/${id}/lock`, root).send({ hours: 2, reason: 'Suspicious activity' });
    expect(lock.status).toBe(200);
    expect(lock.body.data.locked).toBe(true);
    expect(await isAlive(token2)).toBe(false);
    const refused = await call('post', '/manage/auth/login').send({ email, password: PASSWORD });
    expect(refused.status).toBe(401);
    expect(refused.body.message).toMatch(/locked/i);
    /* A reset link does not end a lock set by the Super Admin. */
    await call('post', '/manage/auth/forgot-password').send({ email });
    const reset = await call('post', '/manage/auth/reset-password').send({ token: lastLink(email), password: 'Another12345' });
    expect(reset.status).toBe(200);
    expect((await call('post', '/manage/auth/login').send({ email, password: 'Another12345' })).status).toBe(401);
    expect((await call('post', `/platform/project-admins/${id}/unlock`, root)).body.data.locked).toBe(false);
    expect((await call('post', '/manage/auth/login').send({ email, password: 'Another12345' })).status).toBe(200);

    /* The only administrator of a project: deactivating says which project is left without one; deleting is refused. */
    const only = await call('get', `/platform/project-admins?search=${encodeURIComponent(b.adminEmail)}`, root);
    const bId = only.body.data[0].id as string;
    expect((await call('delete', `/platform/project-admins/${bId}`, root)).status).toBe(409);
    const off = await call('post', `/platform/project-admins/${bId}/status`, root).send({ status: 'INACTIVE' });
    expect(off.body.data.withoutAdmin).toHaveLength(1);
    expect(await isAlive(b.token)).toBe(false);

    /* Another administrator in the project: the account can be deleted; the record stays in the log. */
    expect((await call('delete', `/platform/project-admins/${id}`, root)).status).toBe(200);
    expect((await call('get', `/platform/project-admins/${id}`, root)).status).toBe(404);
    const log = await call('get', '/platform/security-log?kind=accounts', root);
    expect(log.body.data.map((e: { action: string }) => e.action)).toEqual(
      expect.arrayContaining(['project.admin_account_created', 'project.admin_account_suspended', 'project.admin_account_activated', 'project.admin_locked', 'project.admin_unlocked', 'project.admin_deleted']),
    );
  });

  it('resets passwords by link or temporary password, forces a change, revokes credentials', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    const id = (await call('get', `/platform/project-admins?search=${encodeURIComponent(p.adminEmail)}`, root)).body.data[0].id as string;

    const link = await call('post', `/platform/project-admins/${id}/password`, root).send({ mode: 'link' });
    expect(link.status).toBe(200);
    expect(await isAlive(p.token)).toBe(false);
    const token = lastLink(p.adminEmail);
    expect((await call('post', '/manage/auth/reset-password').send({ token, password: 'Changed12345' })).status).toBe(200);

    const temp = await call('post', `/platform/project-admins/${id}/password`, root).send({ mode: 'temporary', password: 'Temporary123' });
    expect(temp.status).toBe(200);
    expect(JSON.stringify(temp.body)).not.toContain('Temporary123');
    const login = await call('post', '/manage/auth/login').send({ email: p.adminEmail, password: 'Temporary123' });
    expect(login.status).toBe(200);
    expect(login.body.data.user.mustChangePassword).toBe(true);
    /* Until changed, only the password can be changed. */
    expect((await call('get', '/manage/forms', login.body.data.token)).status).toBe(403);
    await call('post', '/manage/auth/password', login.body.data.token).send({ currentPassword: 'Temporary123', newPassword: PASSWORD });

    const live = await staffToken(p.adminEmail, p.id);
    const forced = await call('post', `/platform/project-admins/${id}/force-password-change`, root).send({ required: true });
    expect(forced.body.data.must_change_password).toBe(true);
    expect((await call('get', '/manage/forms', live)).status).toBe(403);
    await call('post', `/platform/project-admins/${id}/force-password-change`, root).send({ required: false });
    expect((await call('get', '/manage/forms', live)).status).toBe(200);

    /* Revoking: every session and every unused link. */
    await call('post', '/manage/auth/forgot-password').send({ email: p.adminEmail });
    const unused = lastLink(p.adminEmail);
    const revoke = await call('post', `/platform/project-admins/${id}/revoke-credentials`, root);
    expect(revoke.body.data.sessions).toBeGreaterThanOrEqual(1);
    expect(await isAlive(live)).toBe(false);
    expect((await call('post', '/manage/auth/reset-password').send({ token: unused, password: 'Changed99999' })).status).not.toBe(200);
  });
});

describe('Session management', () => {
  it('lists sessions with device and IP, ends one, signs one administrator out, then everyone (members keep theirs)', async () => {
    const root = await superAdmin();
    const a = await createProject(root);
    const b = await createProject(root);
    const member = await memberWith(a, ['forms.view']);
    const ua = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36' };
    const login = await call('post', '/manage/auth/login', null, ua).send({ email: a.adminEmail, password: PASSWORD });
    const second = login.body.data.token as string;

    const list = await call('get', `/platform/sessions?search=${encodeURIComponent(a.adminEmail)}`, root);
    expect(list.status).toBe(200);
    const chrome = list.body.data.sessions.find((s: { user_agent: string }) => s.user_agent === ua['User-Agent']);
    expect(chrome.device).toMatchObject({ browser: expect.stringMatching(/^Chrome/), os: expect.stringMatching(/^Windows/), type: 'Desktop' });
    expect(chrome.status).toBe('ACTIVE');
    expect(list.body.data.sessions.every((s: { email: string }) => s.email === a.adminEmail)).toBe(true);
    /* Members' sessions are not Project Administrator sessions. */
    expect((await call('get', `/platform/sessions?search=${encodeURIComponent(member.email)}`, root)).body.data.sessions).toHaveLength(0);

    expect((await call('post', `/platform/sessions/${chrome.id}/revoke`, root)).status).toBe(200);
    expect(await isAlive(second)).toBe(false);
    expect(await isAlive(a.token)).toBe(true);
    expect((await call('post', `/platform/sessions/${chrome.id}/revoke`, root)).status).toBe(404);
    const ended = await call('get', '/platform/sessions?status=ended', root);
    expect(ended.body.data.sessions.find((s: { id: string }) => s.id === chrome.id)).toMatchObject({ status: 'ENDED', revoke_reason: 'SUPER_ADMIN' });

    const aId = (await call('get', `/platform/project-admins?search=${encodeURIComponent(a.adminEmail)}`, root)).body.data[0].id as string;
    expect((await call('post', `/platform/project-admins/${aId}/sign-out`, root)).body.data.sessions).toBe(1);
    expect(await isAlive(a.token)).toBe(false);

    const again = await staffToken(a.adminEmail, a.id);
    expect((await call('post', '/platform/sessions/revoke-all', root).send({})).status).toBe(422);
    const all = await call('post', '/platform/sessions/revoke-all', root).send({ confirm: true });
    expect(all.status).toBe(200);
    expect(all.body.data.admins).toBeGreaterThanOrEqual(2);
    expect(await isAlive(again)).toBe(false);
    expect(await isAlive(b.token)).toBe(false);
    expect(await isAlive(member.token)).toBe(true);
    expect((await call('get', '/platform/sessions', root)).body.data.summary.sessions).toBe(0);

    const log = await call('get', '/platform/security-log?kind=sessions', root);
    expect(log.body.data.map((e: { action: string }) => e.action)).toEqual(expect.arrayContaining(['project.admin_session_revoked', 'project.admin_signed_out', 'project.admins_signed_out_all']));
  });
});

describe('Security in the workspace (members)', () => {
  it('members with the permissions reset passwords, sign members out and reset two-factor; never of Project Administrators or themselves', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    const lead = await memberWith(p, ['users.view', 'users.reset_password', 'users.sessions', 'users.two_factor', 'audit.sign_ins']);
    const plain = await memberWith(p, ['forms.view']);
    const { recoveryCodes } = await enableMfa(plain.token);
    expect(recoveryCodes).toHaveLength(10);
    const members = await call('get', '/manage/members', lead.token);
    const admin = members.body.data.find((m: { email: string }) => m.email === p.adminEmail);
    const self = members.body.data.find((m: { email: string }) => m.email === lead.email);
    expect(members.body.data.find((m: { email: string }) => m.email === plain.email).mfa_enabled).toBe(true);

    expect((await call('post', `/manage/members/${plain.membershipId}/sign-out`, lead.token)).status).toBe(200);
    expect(await isAlive(plain.token)).toBe(false);
    expect((await call('post', `/manage/members/${plain.membershipId}/reset-two-factor`, lead.token).send({ password: 'wrong-one-1' })).status).toBe(422);
    expect((await call('post', `/manage/members/${plain.membershipId}/reset-two-factor`, lead.token).send({ password: PASSWORD })).status).toBe(200);
    /* A reset link ends the member's open sessions in the project at once, as the dialog says. */
    const plainAgain = await staffToken(plain.email, p.id);
    expect(await isAlive(plainAgain)).toBe(true);
    expect((await call('post', `/manage/members/${plain.membershipId}/reset-password`, lead.token)).status).toBe(200);
    expect(await isAlive(plainAgain)).toBe(false);

    /* A Project Administrator: only the Super Admin. Oneself: on the profile page. */
    for (const [target, status] of [[admin, 403], [self, 409]] as const) {
      expect((await call('post', `/manage/members/${target.membership_id}/reset-password`, lead.token)).status).toBe(status);
      expect((await call('post', `/manage/members/${target.membership_id}/sign-out`, lead.token)).status).toBe(status);
      expect((await call('post', `/manage/members/${target.membership_id}/reset-two-factor`, lead.token).send({ password: PASSWORD })).status).toBe(status);
    }
    /* Without the permission: refused. */
    expect((await call('post', `/manage/members/${lead.membershipId}/sign-out`, plain.token)).status).toBe(401);
    const signIns = await call('get', '/manage/sign-ins', lead.token);
    expect(signIns.status).toBe(200);
    expect(signIns.body.data.length).toBeGreaterThan(0);
    expect((await call('get', '/manage/sessions', lead.token)).status).toBe(200);
  });
});
