import supertest from 'supertest';
import { afterAll, beforeAll } from 'vitest';
import { createApp } from '../../src/app';
import { pool, rows, SCHEMA } from '../../src/db/pool';
import { seed } from '../../src/db/seeds';
import type { FormSchema } from '../../src/engine';
import { hashPassword } from '../../src/lib/passwords';
import { testOutbox } from '../../src/services/mailer';
import { testSms } from '../../src/services/sms';

/*
 * Test helpers: a fresh schema per test file, the app driven through HTTP (supertest) exactly as clients use it. Every
 * person and answer is invented.
 */
export const app = createApp();
export const API = '/api/v1';

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';
export const call = (method: Method, path: string, token?: string | null, headers: Record<string, string> = {}) => {
  let r = supertest(app)[method](`${API}${path}`);
  if (token) r = r.set('Authorization', `Bearer ${token}`);
  for (const [k, v] of Object.entries(headers)) r = r.set(k, v);
  return r;
};

export async function resetDatabase(): Promise<void> {
  const tables = await rows<{ t: string }>(
    `SELECT quote_ident(tablename) AS t FROM pg_tables WHERE schemaname = $1 AND tablename NOT IN ('schema_migrations', 'permissions')`,
    [SCHEMA],
  );
  /* TRUNCATE is not row-level: it empties every project's rows. Append-only triggers do not fire on TRUNCATE. */
  await pool.query(`TRUNCATE ${tables.map((x) => x.t).join(', ')} RESTART IDENTITY CASCADE`);
  await seed();
  testOutbox.length = 0;
  testSms.length = 0;
}

/* Call once per file. */
export function useDatabase(): void {
  beforeAll(async () => {
    await resetDatabase();
  });
  afterAll(async () => {
    await pool.end();
  });
}

export const PASSWORD = 'Secret12345';
let n = 0;
export const unique = (prefix = 'x') => `${prefix}${++n}${Date.now() % 100000}`;

/* ---------------------------------------------------------------------------------------------------- platform */

export async function superAdmin(): Promise<string> {
  const email = `${unique('root')}@platform.test`;
  await pool.query(`INSERT INTO platform_admins (email, name, password_hash) VALUES ($1, 'Root', $2)`, [email, await hashPassword(PASSWORD)]);
  const r = await call('post', '/platform/auth/login').send({ email, password: PASSWORD });
  if (r.status !== 200) throw new Error(`super admin login failed: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.data.token as string;
}

/* The link of the last e-mail to `to` (invitation, reset). */
export function lastLink(to: string): string {
  const mail = [...testOutbox].reverse().find((m) => m.to === to);
  if (!mail) throw new Error(`no e-mail to ${to}`);
  const m = /#token=([A-Za-z0-9_-]+)/.exec(mail.text) ?? /#resume=([A-Za-z0-9_-]+)/.exec(mail.text);
  if (!m) throw new Error('no token in the e-mail');
  return m[1]!;
}
export function lastCode(to: string): string {
  const mail = [...testOutbox].reverse().find((m) => m.to === to);
  const sms = [...testSms].reverse().find((s) => s.to === to);
  const text = mail?.text ?? sms?.text ?? '';
  const m = /\b(\d{6})\b/.exec(text);
  if (!m) throw new Error(`no code for ${to}`);
  return m[1]!;
}

export interface TestProject {
  id: string;
  slug: string;
  code: string;
  adminEmail: string;
  /* A staff token bound to this project (the admin's). */
  token: string;
}

/* A project created by the Super Admin, its administrator invited and signed in. */
export async function createProject(root: string, over: { name?: string; slug?: string; adminEmail?: string } = {}): Promise<TestProject> {
  const name = over.name ?? `Project ${unique()}`;
  const code = unique('P').toUpperCase().slice(0, 12);
  const adminEmail = over.adminEmail ?? `${unique('admin')}@example.test`;
  const r = await call('post', '/platform/projects', root).send({ name, code, ...(over.slug ? { slug: over.slug } : {}), admin: { name: 'Admin', email: adminEmail } });
  if (r.status !== 201) throw new Error(`create project failed: ${r.status} ${JSON.stringify(r.body)}`);
  const id = r.body.data.id as string;
  if (!r.body.data.admin.existingUser) {
    const token = lastLink(adminEmail);
    const a = await call('post', '/manage/auth/accept-invitation').send({ token, password: PASSWORD });
    if (a.status !== 200) throw new Error(`accept failed: ${JSON.stringify(a.body)}`);
  }
  const token = await staffToken(adminEmail, id);
  return { id, slug: r.body.data.slug, code, adminEmail, token };
}

/* Signs a staff member in and selects the project. */
export async function staffToken(email: string, projectId: string, password = PASSWORD): Promise<string> {
  const login = await call('post', '/manage/auth/login').send({ email, password });
  if (login.status !== 200) throw new Error(`staff login failed: ${login.status} ${JSON.stringify(login.body)}`);
  if (login.body.data.activeProjectId === projectId) return login.body.data.token;
  const s = await call('post', '/manage/auth/select-project', login.body.data.token).send({ projectId });
  if (s.status !== 200) throw new Error(`select failed: ${s.status} ${JSON.stringify(s.body)}`);
  return s.body.data.token;
}

/* A member with a new role of the given permissions (invited with a temporary password changed at once). */
export async function memberWith(project: TestProject, permissions: string[], extra: { fieldAccess?: Record<string, Record<string, string>>; recordScope?: 'ALL' | 'ASSIGNED'; roleName?: string } = {}) {
  const role = await call('post', '/manage/roles', project.token).send({
    name: extra.roleName ?? unique('Role '),
    permissions,
    fieldAccess: extra.fieldAccess ?? {},
    recordScope: extra.recordScope ?? 'ALL',
  });
  if (role.status !== 201) throw new Error(`role failed: ${JSON.stringify(role.body)}`);
  const email = `${unique('staff')}@example.test`;
  const temp = 'Temporary123';
  const m = await call('post', '/manage/members', project.token).send({ name: 'Staff Member', email, mode: 'password', password: temp, roleIds: [role.body.data.id] });
  if (m.status !== 201) throw new Error(`member failed: ${JSON.stringify(m.body)}`);
  const login = await call('post', '/manage/auth/login').send({ email, password: temp });
  await call('post', '/manage/auth/password', login.body.data.token).send({ currentPassword: temp, newPassword: PASSWORD });
  const token = await staffToken(email, project.id);
  return { email, token, roleId: role.body.data.id as string, membershipId: m.body.data.membershipId as string, userId: m.body.data.userId as string };
}

/* ------------------------------------------------------------------------------------------------------- forms */

export const schemaOf = (fields: FormSchema['pages'][number]['sections'][number]['fields'], extra: Partial<FormSchema> = {}): FormSchema => ({
  schemaVersion: 1,
  pages: [{ id: 'p1', title: 'Page 1', sections: [{ id: 's1', fields }] }],
  ...extra,
});

export const BASIC_FIELDS: FormSchema['pages'][number]['sections'][number]['fields'] = [
  { id: 'f1', key: 'full_name', type: 'text', label: 'Full name', required: true, validation: { maxLength: 100 }, flags: { listable: true } },
  { id: 'f2', key: 'email', type: 'email', label: 'Email', required: true },
  {
    id: 'f3',
    key: 'technology',
    type: 'select',
    label: 'Technology',
    required: true,
    options: [
      { value: 'java', label: 'Java' },
      { value: 'python', label: 'Python' },
      { value: 'cobol', label: 'COBOL', active: false },
    ],
  },
];

/* A form with a schema, published, with settings. Returns its id and slug. */
export async function publishedForm(
  project: TestProject,
  schema: FormSchema,
  settings: Record<string, unknown> = {},
  opts: { name?: string; slug?: string; authMode?: string } = {},
): Promise<{ id: string; slug: string }> {
  const c = await call('post', '/manage/forms', project.token).send({ name: opts.name ?? unique('Form '), ...(opts.slug ? { slug: opts.slug } : {}), authMode: opts.authMode ?? 'ANONYMOUS' });
  if (c.status !== 201) throw new Error(`form failed: ${JSON.stringify(c.body)}`);
  const id = c.body.data.id as string;
  const d = await call('put', `/manage/forms/${id}/draft`, project.token).send({ schema, revision: c.body.data.draft.revision });
  if (d.status !== 200) throw new Error(`draft failed: ${JSON.stringify(d.body)}`);
  if (Object.keys(settings).length) {
    const s = await call('patch', `/manage/forms/${id}/settings`, project.token).send(settings);
    if (s.status !== 200) throw new Error(`settings failed: ${JSON.stringify(s.body)}`);
  }
  const p = await call('post', `/manage/forms/${id}/publish`, project.token).send({});
  if (p.status !== 200) throw new Error(`publish failed: ${JSON.stringify(p.body)}`);
  return { id, slug: c.body.data.slug };
}

/* ------------------------------------------------------------------------------------------------- candidates */

/* An anonymous application: started, with its resume token. */
export async function anonymousApplication(project: TestProject, formSlug: string) {
  const r = await call('post', `/public/p/${project.slug}/${formSlug}/application`);
  if (r.status !== 201) throw new Error(`start failed: ${r.status} ${JSON.stringify(r.body)}`);
  const resume = r.body.data.resumeToken as string;
  const headers = { 'X-Resume-Token': resume };
  const base = `/public/p/${project.slug}/${formSlug}/application`;
  return {
    resume,
    headers,
    base,
    revision: r.body.data.application.revision as number,
    id: r.body.data.application.id as string,
    save: (answers: Record<string, unknown>, revision: number) => call('patch', base, null, headers).send({ answers, revision }),
    submit: (body: Record<string, unknown> = {}) => call('post', `${base}/submit`, null, headers).send(body),
    get: () => call('get', base, null, headers),
  };
}

/* Fills and submits an anonymous application. */
export async function submitAnonymous(project: TestProject, formSlug: string, answers: Record<string, unknown>) {
  const a = await anonymousApplication(project, formSlug);
  const s = await a.save(answers, a.revision);
  if (s.status !== 200) throw new Error(`save failed: ${JSON.stringify(s.body)}`);
  if (Object.keys(s.body.data.errors).length) throw new Error(`save errors: ${JSON.stringify(s.body.data.errors)}`);
  const r = await a.submit();
  if (r.status !== 200) throw new Error(`submit failed: ${JSON.stringify(r.body)}`);
  return { ...a, number: r.body.data.number as string };
}
