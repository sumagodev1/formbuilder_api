import { describe, expect, it } from 'vitest';
import { withSystem } from '../src/db/pool';
import { utcToZoned } from '../src/lib/dates';
import { BASIC_FIELDS, call, createProject, lastLink, PASSWORD, publishedForm, schemaOf, staffToken, superAdmin, unique, useDatabase } from './helpers/setup';

useDatabase();

/* Field errors of a 422 answer by field: { 'body.admin.email': ['Email is required'] }. */
const errorsOf = (body: { error?: { details?: { field?: string; message: string }[] } }) => {
  const out: Record<string, string[]> = {};
  for (const d of body.error?.details ?? []) (out[d.field ?? ''] ??= []).push(d.message);
  return out;
};
const newProject = (over: Record<string, unknown> = {}, admin: Record<string, unknown> = {}) => ({
  name: `Project ${unique()}`,
  admin: { name: 'Asha Rao', email: `${unique('adm')}@example.test`, ...admin },
  ...over,
});
const inMinutes = (min: number, tz = 'Asia/Kolkata') => utcToZoned(new Date(Date.now() + min * 60_000), tz);

describe('Create project: one message per field', () => {
  it('an empty administrator e-mail is only "required"; a malformed one only "not valid"', async () => {
    const root = await superAdmin();
    const empty = await call('post', '/platform/projects', root).send(newProject({}, { email: '' }));
    expect(empty.status).toBe(422);
    expect(errorsOf(empty.body)['body.admin.email']).toEqual(['Email is required']);
    const blank = await call('post', '/platform/projects', root).send(newProject({}, { email: '   ' }));
    expect(errorsOf(blank.body)['body.admin.email']).toEqual(['Email is required']);
    const bad = await call('post', '/platform/projects', root).send(newProject({}, { email: 'not-an-email' }));
    expect(errorsOf(bad.body)['body.admin.email']).toEqual(['Enter a valid email address']);
  });
});

describe('Project expiry', () => {
  it('must be in the future when set on a new project, in the project time zone', async () => {
    const root = await superAdmin();
    const past = await call('post', '/platform/projects', root).send(newProject({ expiresLocal: inMinutes(-5) }));
    expect(past.status).toBe(422);
    expect(errorsOf(past.body)['body.expiresLocal']).toEqual(['Choose a future expiry date and time']);
    const pastIso = await call('post', '/platform/projects', root).send(newProject({ expiresAt: new Date(Date.now() - 60_000).toISOString() }));
    expect(errorsOf(pastIso.body)['body.expiresAt']).toEqual(['Choose a future expiry date and time']);
    const local = inMinutes(120, 'America/New_York');
    const ok = await call('post', '/platform/projects', root).send(newProject({ timezone: 'America/New_York', expiresLocal: local }));
    expect(ok.status).toBe(201);
    const detail = await call('get', `/platform/projects/${ok.body.data.id}`, root);
    expect(detail.body.data.expires_local).toBe(local);
    expect(Math.abs(new Date(detail.body.data.expires_at).getTime() - (Date.now() + 120 * 60_000))).toBeLessThan(120_000);
  });

  it('must be a day and time that exist', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    for (const expiresLocal of ['2099-02-31T10:00', '2099-13-01T10:00', '2099-01-10T24:30']) {
      const added = await call('post', '/platform/projects', root).send(newProject({ expiresLocal }));
      expect(added.status, expiresLocal).toBe(422);
      expect(errorsOf(added.body), expiresLocal).toEqual({ 'body.expiresLocal': ['Enter a date and time that exist'] });
      const edited = await call('patch', `/platform/projects/${p.id}`, root).send({ expiresLocal });
      expect(edited.status, expiresLocal).toBe(422);
      expect(errorsOf(edited.body), expiresLocal).toEqual({ 'body.expiresLocal': ['Enter a date and time that exist'] });
    }
    for (const expiresAt of ['2099-02-31T10:00:00Z', '2099-13-01T10:00:00Z'])
      expect((await call('patch', `/platform/projects/${p.id}`, root).send({ expiresAt })).status, expiresAt).toBe(422);
    expect((await call('get', `/platform/projects/${p.id}`, root)).body.data.expires_at).toBeNull();
  });

  it('a changed expiry must be in the future (an earlier time today too); an unchanged past one does not block other edits', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    const earlierToday = await call('patch', `/platform/projects/${p.id}`, root).send({ expiresLocal: inMinutes(-1) });
    expect(earlierToday.status).toBe(422);
    expect(errorsOf(earlierToday.body)['body.expiresLocal']).toEqual(['Choose a future expiry date and time']);
    expect((await call('patch', `/platform/projects/${p.id}`, root).send({ expiresLocal: inMinutes(60) })).status).toBe(200);
    /* The project expires (the clock passed the expiry); its other fields can still be edited with the expiry sent back. */
    await withSystem((db) => db.query(`UPDATE projects SET expires_at = now() - interval '1 day' WHERE id = $1`, [p.id]));
    const current = (await call('get', `/platform/projects/${p.id}`, root)).body.data;
    expect(current.expired).toBe(true);
    const edit = await call('patch', `/platform/projects/${p.id}`, root).send({ name: 'Renamed project', expiresLocal: current.expires_local, maxForms: 5 });
    expect(edit.status).toBe(200);
    expect(edit.body.data.name).toBe('Renamed project');
    expect(new Date(edit.body.data.expires_at).getTime()).toBe(new Date(current.expires_at).getTime());
    /* Clearing the expiry stays possible. */
    expect((await call('patch', `/platform/projects/${p.id}`, root).send({ expiresLocal: null })).body.data.expires_at).toBeNull();
  });
});

describe('Platform settings: support phone', () => {
  it('refuses letters, accepts the phone formats of phone fields, stays optional', async () => {
    const root = await superAdmin();
    const bad = await call('put', '/platform/settings', root).send({ supportPhone: 'dgdfgdf' });
    expect(bad.status).toBe(422);
    expect(errorsOf(bad.body)['body.supportPhone']).toEqual(['Enter a valid support phone number']);
    expect((await call('put', '/platform/settings', root).send({ supportPhone: '12' })).status).toBe(422);
    for (const ok of ['+91 98765 43210', '020-2612 3456', '(020) 2612-3456', '1800 123 4567']) {
      const r = await call('put', '/platform/settings', root).send({ supportPhone: ok });
      expect(r.status, ok).toBe(200);
      expect(r.body.data.supportPhone).toBe(ok);
    }
    const cleared = await call('put', '/platform/settings', root).send({ supportPhone: '' });
    expect(cleared.status).toBe(200);
    expect(cleared.body.data.supportPhone).toBeNull();
  });
});

describe('Platform settings: console theme', () => {
  it('is light until set, takes LIGHT or COLOURED only, and is public like the colours', async () => {
    const root = await superAdmin();
    expect(['LIGHT', 'COLOURED']).toContain((await call('get', '/public/platform')).body.data.consoleTheme);
    expect((await call('put', '/platform/settings', root).send({ consoleTheme: 'DARK' })).status).toBe(422);
    const coloured = await call('put', '/platform/settings', root).send({ consoleTheme: 'COLOURED', sidebarColor: '#0b1020' });
    expect(coloured.status).toBe(200);
    expect(coloured.body.data).toMatchObject({ consoleTheme: 'COLOURED', sidebarColor: '#0b1020' });
    expect((await call('get', '/public/platform')).body.data.consoleTheme).toBe('COLOURED');
    /* Other settings saved later keep it. */
    expect((await call('put', '/platform/settings', root).send({ supportPhone: '' })).body.data.consoleTheme).toBe('COLOURED');
    expect((await call('put', '/platform/settings', root).send({ consoleTheme: 'LIGHT' })).body.data.consoleTheme).toBe('LIGHT');
  });

  it('keeps the project workspace theme apart from the console theme', async () => {
    const root = await superAdmin();
    expect(['LIGHT', 'COLOURED']).toContain((await call('get', '/public/platform')).body.data.workspaceTheme);
    expect((await call('put', '/platform/settings', root).send({ workspaceTheme: 'DARK' })).status).toBe(422);
    const r = await call('put', '/platform/settings', root).send({ workspaceTheme: 'COLOURED', consoleTheme: 'LIGHT' });
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ workspaceTheme: 'COLOURED', consoleTheme: 'LIGHT' });
    expect((await call('get', '/public/platform')).body.data.workspaceTheme).toBe('COLOURED');
    expect((await call('put', '/platform/settings', root).send({ workspaceTheme: 'LIGHT' })).body.data.workspaceTheme).toBe('LIGHT');
  });
});

describe('Super Admin password change', () => {
  it('ends every session, this one too; the old password stops working, the new one works', async () => {
    const root = await superAdmin();
    const email = (await call('get', '/platform/auth/me', root)).body.data.email as string;
    const other = (await call('post', '/platform/auth/login').send({ email, password: PASSWORD })).body.data.token as string;
    /* A failed change keeps the session. */
    const wrong = await call('post', '/platform/auth/password', root).send({ currentPassword: 'Wrong12345x', newPassword: 'NewSecret2026' });
    expect(wrong.status).toBe(422);
    expect(errorsOf(wrong.body)['body.currentPassword']).toEqual(['Current password is not correct']);
    const short = await call('post', '/platform/auth/password', root).send({ currentPassword: PASSWORD, newPassword: 'short1' });
    expect(short.status).toBe(422);
    expect((await call('get', '/platform/projects', root)).status).toBe(200);

    const changed = await call('post', '/platform/auth/password', root).send({ currentPassword: PASSWORD, newPassword: 'NewSecret2026' });
    expect(changed.status).toBe(200);
    expect((await call('get', '/platform/auth/me', root)).status).toBe(401);
    expect((await call('get', '/platform/projects', root)).status).toBe(401);
    expect((await call('get', '/platform/projects', other)).status).toBe(401);
    expect((await call('post', '/platform/auth/login').send({ email, password: PASSWORD })).status).toBe(401);
    const again = await call('post', '/platform/auth/login').send({ email, password: 'NewSecret2026' });
    expect(again.status).toBe(200);
    expect((await call('get', '/platform/projects', again.body.data.token)).status).toBe(200);
  });
});

describe('Add administrator: name', () => {
  it('refuses blank, whitespace-only and digits-only names; accepts names in local scripts with name punctuation', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    const add = (name: string) => call('post', `/platform/projects/${p.id}/admins`, root).send({ name, email: `${unique('fresh')}@example.test` });
    for (const [name, message] of [
      ['', 'Name is required'],
      ['    ', 'Name is required'],
      ['565657567', 'Name must contain at least one letter'],
      ['Asha 123', "Name can contain only letters, spaces and the characters . ' -"],
    ] as const) {
      const r = await add(name);
      expect(r.status, name).toBe(422);
      expect(errorsOf(r.body)['body.name'], name).toEqual([message]);
    }
    for (const name of ['सुमित पाटील', 'क्षितिज', "Mary-Jane O'Neil", 'Dr. A. K. Rao', 'Zoë Ångström']) {
      const r = await add(name);
      expect(r.status, name).toBe(201);
    }
    const detail = await call('get', `/platform/projects/${p.id}`, root);
    expect(detail.body.data.admins.map((a: { name: string }) => a.name)).toEqual(expect.arrayContaining(['सुमित पाटील', 'क्षितिज']));
  });
});

describe('Accepting an invitation', () => {
  it('activates the membership once; a refresh or a second opening says "already accepted" and grants nothing', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    const email = `${unique('invitee')}@example.test`;
    expect((await call('post', `/platform/projects/${p.id}/admins`, root).send({ name: 'Invited Admin', email })).status).toBe(201);
    const token = lastLink(email);

    const who = await call('post', '/manage/auth/invitation').send({ token });
    expect(who.status).toBe(200);
    expect(who.body.data.email).toBe(email);
    const accept = await call('post', '/manage/auth/accept-invitation').send({ token, password: 'Accepted2026' });
    expect(accept.status).toBe(200);
    expect(accept.body.message).toBe('Invitation accepted. You can sign in now.');

    /* The page opened again (refresh, Back, the e-mail link): accepted already — no session, no second acceptance. */
    const reopen = await call('post', '/manage/auth/invitation').send({ token });
    expect(reopen.status).toBe(409);
    expect(reopen.body.error.code).toBe('INVITATION_ACCEPTED');
    expect(reopen.body.data ?? null).toBeNull();
    const twice = await call('post', '/manage/auth/accept-invitation').send({ token, password: 'Different2026' });
    expect(twice.status).toBe(409);
    expect(twice.body.error.code).toBe('INVITATION_ACCEPTED');
    /* The second attempt changed nothing: the first password still works, the second does not. */
    expect((await call('post', '/manage/auth/login').send({ email, password: 'Different2026' })).status).toBe(401);
    const staff = await staffToken(email, p.id, 'Accepted2026');
    const ctx = await call('get', '/manage/context', staff);
    expect(ctx.body.data.project.id).toBe(p.id);
    expect(ctx.body.data.isProjectAdmin).toBe(true);
    const rows = await withSystem((db) =>
      db.query(`SELECT m.status, u.status AS user_status FROM project_memberships m JOIN users u ON u.id = m.user_id WHERE m.project_id = $1 AND u.email = $2`, [p.id, email]),
    );
    expect(rows.rows).toEqual([{ status: 'ACTIVE', user_status: 'ACTIVE' }]);
  });

  it('keeps refusing invalid, expired and replaced links as not valid', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    const bogus = await call('post', '/manage/auth/invitation').send({ token: 'x'.repeat(43) });
    expect(bogus.status).toBe(400);
    expect(bogus.body.message).toBe('This link is not valid or has expired. Ask for a new one.');

    const email = `${unique('replaced')}@example.test`;
    const added = await call('post', `/platform/projects/${p.id}/admins`, root).send({ name: 'Replaced Link', email });
    const first = lastLink(email);
    /* A resent invitation replaces the first link; the account is still invited, so the old link is just not valid. */
    expect((await call('post', `/platform/projects/${p.id}/admins/${added.body.data.userId}/reset`, root)).status).toBe(200);
    expect((await call('post', '/manage/auth/invitation').send({ token: first })).status).toBe(400);
    expect((await call('post', '/manage/auth/accept-invitation').send({ token: first, password: 'Accepted2026' })).status).toBe(400);

    const second = lastLink(email);
    await withSystem((db) => db.query(`UPDATE user_tokens SET expires_at = now() - interval '1 minute' WHERE used_at IS NULL AND user_id = $1`, [added.body.data.userId]));
    expect((await call('post', '/manage/auth/invitation').send({ token: second })).status).toBe(400);
  });
});

describe('Sign-in and confirmations: an empty password', () => {
  it('is "Password is required" or "Current password is required", in words people understand', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    for (const path of ['/platform/auth/login', '/manage/auth/login']) {
      const empty = await call('post', path).send({ email: 'someone@example.test', password: '' });
      expect(empty.status).toBe(422);
      expect(errorsOf(empty.body)['body.password']).toEqual(['Password is required']);
      const missing = await call('post', path).send({ email: 'someone@example.test' });
      expect(errorsOf(missing.body)['body.password']).toEqual(['Password is required']);
    }
    const form = await publishedForm(p, schemaOf(BASIC_FIELDS), {}, { authMode: 'ACCOUNT' });
    const candidate = await call('post', `/public/p/${p.slug}/${form.slug}/auth/login`).send({ email: 'someone@example.test', password: '' });
    expect(errorsOf(candidate.body)['body.password']).toEqual(['Password is required']);

    const staff = await call('post', '/manage/auth/password', p.token).send({ currentPassword: '', newPassword: 'Another2026x' });
    expect(errorsOf(staff.body)['body.currentPassword']).toEqual(['Current password is required']);
    const platform = await call('post', '/platform/auth/password', root).send({ currentPassword: '', newPassword: 'Another2026x' });
    expect(errorsOf(platform.body)['body.currentPassword']).toEqual(['Current password is required']);
  });
});

describe('Public path suggestions', () => {
  it('never suggest a reserved path; a project created without a path gets a free one', async () => {
    const root = await superAdmin();
    for (const name of ['Support', 'Manage', 'Help']) {
      const r = await call('get', `/platform/slug-suggestion?name=${name}`, root);
      expect(r.body.data.slug).toBe(`${name.toLowerCase()}-2`);
    }
    const created = await call('post', '/platform/projects', root).send(newProject({ name: 'Help' }));
    expect(created.status).toBe(201);
    expect(created.body.data.slug).toBe('help-2');
    /* A path the Super Admin typed is used as typed: a reserved one is refused, in the rule's words. */
    const typed = await call('post', '/platform/projects', root).send(newProject({ slug: 'Help' }));
    expect(typed.status).toBe(422);
    expect(errorsOf(typed.body)['body.slug']).toEqual(['Public path: this path is reserved']);
  });
});
