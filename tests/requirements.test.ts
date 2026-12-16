import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import supertest from 'supertest';
import { describe, expect, it } from 'vitest';
import { env } from '../src/config/env';
import { pool, withSystem } from '../src/db/pool';
import { schemaIssues } from '../src/forms/schema-check';
import { runExports } from '../src/modules/exports';
import { deliverDue } from '../src/notifications/service';
import { testOutbox } from '../src/services/mailer';
import { API, anonymousApplication, app, BASIC_FIELDS, call, createProject, lastCode, memberWith, publishedForm, schemaOf, staffToken, submitAnonymous, superAdmin, unique, useDatabase, type TestProject } from './helpers/setup';

useDatabase();

let root: string;
let A: TestProject;

describe('database', () => {
  it('installs cleanly from nothing (every migration, in a throw-away schema, rolled back)', async () => {
    const dir = path.join(__dirname, '..', 'src', 'db', 'migrations');
    const files = fs.readdirSync(dir).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`CREATE SCHEMA clean_install_check`);
      await client.query(`SET LOCAL search_path TO clean_install_check`);
      await client.query(`SELECT set_config('app.rls_bypass', 'on', true)`);
      for (const f of files) await client.query(fs.readFileSync(path.join(dir, f), 'utf8'));
      const t = await client.query(`SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'clean_install_check'`);
      expect(t.rows[0].n).toBeGreaterThanOrEqual(29);
      const rls = await client.query(`SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'clean_install_check' AND c.relforcerowsecurity`);
      expect(rls.rows[0].n).toBeGreaterThanOrEqual(23);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});

describe('Super Admin and project administrators', () => {
  it('manages administrator assignments and protects the last active one', async () => {
    root = await superAdmin();
    A = await createProject(root, { name: 'Internship', slug: 'internship-req' });
    const detail = await call('get', `/platform/projects/${A.id}`, root);
    const first = detail.body.data.admins[0].user_id;
    expect((await call('patch', `/platform/projects/${A.id}/admins/${first}`, root).send({ status: 'INACTIVE' })).status).toBe(409);
    const second = await call('post', `/platform/projects/${A.id}/admins`, root).send({ name: 'Second Admin', email: `${unique('second')}@example.test`, mode: 'password', password: 'Temporary123' });
    expect(second.status).toBe(201);
    const r = await call('patch', `/platform/projects/${A.id}/admins/${first}`, root).send({ status: 'INACTIVE' });
    expect(r.status).toBe(200);
    /* Removing the access ends their session in the project at once. */
    expect((await call('get', '/manage/context', A.token)).status).toBe(401);
    await call('patch', `/platform/projects/${A.id}/admins/${first}`, root).send({ status: 'ACTIVE' });
    A.token = await staffToken(A.adminEmail, A.id);
    expect((await call('get', '/manage/context', A.token)).status).toBe(200);
  });

  it('invitations use the project wording; the secure link is added by the server', async () => {
    const n = await call('get', '/manage/notifications', A.token);
    const t = n.body.data.templates.find((x: { event: string }) => x.event === 'USER_INVITATION');
    expect(t).toBeDefined();
    await call('put', `/manage/notifications/${t.id}`, A.token).send({ name: t.name, subject: 'Join {{project.name}} now', body: 'Dear {{member.name}}, welcome aboard.', enabled: true, recipients: { candidate: true, emails: ['evil@example.test'] } });
    const role = await call('post', '/manage/roles', A.token).send({ name: 'Viewer', permissions: ['forms.view'] });
    const email = `${unique('invitee')}@example.test`;
    testOutbox.length = 0;
    await call('post', '/manage/members', A.token).send({ name: 'Invited Person', email, roleIds: [role.body.data.id] });
    const mail = testOutbox.find((m) => m.to === email)!;
    expect(mail.subject).toBe('Join Internship now');
    expect(mail.text).toContain('Dear Invited Person, welcome aboard.');
    expect(mail.text).toMatch(/accept-invite#token=/);
    /* Recipients of a security e-mail cannot be redirected. */
    expect(testOutbox.some((m) => m.to === 'evil@example.test')).toBe(false);
  });
});

describe('project-specific public pages', () => {
  it('two projects render their own branding and forms', async () => {
    const B = await createProject(root, { name: 'Scholarship', slug: 'scholarship-req' });
    await call('put', '/manage/branding', A.token).send({ headline: 'Internship 2026', primaryColor: '#123456' });
    await call('put', '/manage/branding', B.token).send({ headline: 'Scholarships', primaryColor: '#abcdef' });
    const fa = await publishedForm(A, schemaOf(BASIC_FIELDS), {}, { slug: 'apply' });
    const fb = await publishedForm(B, schemaOf([BASIC_FIELDS[0]!]), {}, { slug: 'apply' });
    const pa = await call('get', `/public/p/${A.slug}/${fa.slug}`);
    const pb = await call('get', `/public/p/${B.slug}/${fb.slug}`);
    expect(pa.body.data.branding).toMatchObject({ headline: 'Internship 2026', primaryColor: '#123456' });
    expect(pb.body.data.branding).toMatchObject({ headline: 'Scholarships', primaryColor: '#abcdef' });
    expect(pa.body.data.schema.pages[0].sections[0].fields).toHaveLength(3);
    expect(pb.body.data.schema.pages[0].sections[0].fields).toHaveLength(1);
  });
});

describe('narrower role scopes and field flags', () => {
  it('a role limited to one form sees nothing of another', async () => {
    const f1 = await publishedForm(A, schemaOf(BASIC_FIELDS), {}, { slug: 'form-one' });
    const f2 = await publishedForm(A, schemaOf(BASIC_FIELDS), {}, { slug: 'form-two' });
    const s2 = await submitAnonymous(A, f2.slug, { full_name: 'Other Form', email: 'o@example.test', technology: 'java' });
    const scoped = await memberWith(A, ['applications.view', 'dashboard.view']);
    const role = (await call('get', '/manage/roles', A.token)).body.data.find((r: { id: string }) => r.id === scoped.roleId);
    await call('put', `/manage/roles/${role.id}`, A.token).send({ name: role.name, permissions: ['applications.view', 'dashboard.view'], formIds: [f1.id] });
    expect((await call('get', `/manage/applications?formId=${f1.id}`, scoped.token)).status).toBe(200);
    expect((await call('get', `/manage/applications?formId=${f2.id}`, scoped.token)).status).toBe(404);
    expect((await call('get', `/manage/dashboard?formId=${f2.id}`, scoped.token)).status).toBe(404);
    expect((await call('get', `/manage/applications/${s2.id}`, scoped.token)).status).toBe(404);
  });

  it('field export rights are separate from view rights; non-exportable and non-searchable flags hold for everyone', async () => {
    const schema = schemaOf([
      ...BASIC_FIELDS,
      { id: 'n1', key: 'internal_note', type: 'text', label: 'Internal note', flags: { exportable: false } },
      { id: 'n2', key: 'secret_word', type: 'text', label: 'Secret word', flags: { searchable: false } },
    ]);
    const f = await publishedForm(A, schema, {}, { slug: 'flags-form' });
    await submitAnonymous(A, f.slug, { full_name: 'Flag Person', email: 'flag@example.test', technology: 'java', internal_note: 'note', secret_word: 'zebra' });
    const exporter = await memberWith(A, ['applications.view', 'applications.export'], {});
    const role = (await call('get', '/manage/roles', A.token)).body.data.find((r: { id: string }) => r.id === exporter.roleId);
    await call('put', `/manage/roles/${role.id}`, A.token).send({ name: role.name, permissions: ['applications.view', 'applications.export'], exportExclude: { [f.id]: ['email'] } });
    const list = await call('get', `/manage/applications?formId=${f.id}`, exporter.token);
    const meta = Object.fromEntries(list.body.meta.fields.map((x: { key: string; level: string; exportLevel: string }) => [x.key, `${x.level}/${x.exportLevel}`]));
    expect(meta.email).toBe('view/none');
    expect(meta.internal_note).toBe('view/none');
    expect(meta.full_name).toBe('view/view');
    expect((await call('post', '/manage/exports', exporter.token).send({ formId: f.id, format: 'CSV', columns: ['@number', 'email'] })).status).toBe(403);
    expect((await call('post', '/manage/exports', A.token).send({ formId: f.id, format: 'CSV', columns: ['@number', 'internal_note'] })).status).toBe(403);
    /* Search over a non-searchable field finds nothing, even when it is a configured search field. */
    await call('put', '/manage/dashboard-config', A.token).send({
      formId: f.id,
      scope: 'project',
      config: { columns: [{ key: '@number', visible: true }], sort: { key: '@updated', dir: 'DESC' }, pageSize: 25, layout: 'table', searchFields: ['secret_word', 'full_name'], filters: [], cards: [], charts: [] },
    });
    expect((await call('get', `/manage/applications?formId=${f.id}&search=zebra`, A.token)).body.meta.total).toBe(0);
    expect((await call('get', `/manage/applications?formId=${f.id}&search=Flag`, A.token)).body.meta.total).toBe(1);
  });
});

describe('history and dependencies', () => {
  it('an inactive field is not asked any more, while earlier answers stay visible', async () => {
    const f = await publishedForm(A, schemaOf([...BASIC_FIELDS, { id: 'x', key: 'hobby', type: 'text', label: 'Hobby' }]), {}, { slug: 'inactive-field' });
    const old = await submitAnonymous(A, f.slug, { full_name: 'Old Timer', email: 'old@example.test', technology: 'java', hobby: 'chess' });
    await call('put', `/manage/forms/${f.id}/draft`, A.token).send({ schema: schemaOf([...BASIC_FIELDS, { id: 'x', key: 'hobby', type: 'text', label: 'Hobby', active: false }]), revision: 0 });
    expect((await call('post', `/manage/forms/${f.id}/publish`, A.token).send({})).status).toBe(200);
    const fresh = await anonymousApplication(A, f.slug);
    const saved = await fresh.save({ full_name: 'New Comer', hobby: 'golf' }, fresh.revision);
    expect(saved.body.data.answers.hobby).toBeUndefined();
    const detail = await call('get', `/manage/applications/${old.id}`, A.token);
    const hobby = detail.body.data.pages[0].sections[0].fields.find((x: { key: string }) => x.key === 'hobby');
    expect(hobby.text).toBe('chess');
  });

  it('audit-only references never make a record undeletable', async () => {
    const role = await call('post', '/manage/roles', A.token).send({ name: unique('Temp role '), permissions: ['forms.view'] });
    await call('put', `/manage/roles/${role.body.data.id}`, A.token).send({ name: unique('Renamed '), permissions: [] });
    expect((await call('get', `/manage/audit?resource=role`, A.token)).body.meta.total).toBeGreaterThan(0);
    expect((await call('delete', `/manage/roles/${role.body.data.id}`, A.token)).status).toBe(200);
    const m = await memberWith(A, ['forms.view']);
    expect((await call('delete', `/manage/members/${m.membershipId}`, A.token)).status).toBe(200);
  });

  it('a master item deleted while an application using it is submitted: never both', async () => {
    const list = await call('post', '/manage/masters', A.token).send({ name: unique('Cities ') });
    const listId = list.body.data.id;
    await call('post', `/manage/masters/${listId}/items/bulk`, A.token).send({ items: [{ code: 'PUNE', label: 'Pune' }, { code: 'NASIK', label: 'Nashik' }] });
    const item = (await call('get', `/manage/masters/${listId}/items`, A.token)).body.data.find((i: { code: string }) => i.code === 'PUNE');
    const f = await publishedForm(A, schemaOf([BASIC_FIELDS[0]!, { id: 'c', key: 'city', type: 'select', label: 'City', required: true, optionsSource: { type: 'master', listId } }]), {}, { slug: unique('race') });
    for (let i = 0; i < 3; i++) {
      const a = await anonymousApplication(A, f.slug);
      await a.save({ full_name: `Race ${i}`, city: 'PUNE' }, a.revision);
    }
    const drafts = (await call('get', `/manage/applications?formId=${f.id}`, A.token)).body.data;
    expect(drafts).toHaveLength(3);
    const a = await anonymousApplication(A, f.slug);
    await a.save({ full_name: 'Racer', city: 'NASIK' }, a.revision);
    const nasik = (await call('get', `/manage/masters/${listId}/items`, A.token)).body.data.find((i: { code: string }) => i.code === 'NASIK');
    const [submit, del] = await Promise.all([a.submit(), call('delete', `/manage/masters/${listId}/items/${nasik.id}`, A.token)]);
    expect(submit.status === 200 && del.status === 200).toBe(false);
    expect([submit.status, del.status].sort()).toEqual(expect.arrayContaining([200]));
    void item;
  });

  it('submitted applications keep the labels they had', async () => {
    const list = await call('post', '/manage/masters', A.token).send({ name: unique('Colleges ') });
    await call('post', `/manage/masters/${list.body.data.id}/items/bulk`, A.token).send({ items: [{ code: 'COEP', label: 'College of Engineering' }] });
    const f = await publishedForm(A, schemaOf([BASIC_FIELDS[0]!, { id: 'c', key: 'college', type: 'select', label: 'College', optionsSource: { type: 'master', listId: list.body.data.id } }]), {}, { slug: unique('labels') });
    const s = await submitAnonymous(A, f.slug, { full_name: 'Label Keeper', college: 'COEP' });
    const it = (await call('get', `/manage/masters/${list.body.data.id}/items`, A.token)).body.data[0];
    await call('patch', `/manage/masters/${list.body.data.id}/items/${it.id}`, A.token).send({ label: 'COEP Technological University' });
    const d = await call('get', `/manage/applications/${s.id}`, A.token);
    expect(d.body.data.pages[0].sections[0].fields.find((x: { key: string }) => x.key === 'college').text).toBe('College of Engineering');
  });
});

describe('operations', () => {
  it('field-wise progress of drafts', async () => {
    const f = await publishedForm(A, schemaOf(BASIC_FIELDS), {}, { slug: unique('progress') });
    const a = await anonymousApplication(A, f.slug);
    await a.save({ full_name: 'Half Done' }, a.revision);
    await anonymousApplication(A, f.slug);
    const r = await call('get', `/manage/progress?formId=${f.id}`, A.token);
    expect(r.body.data.fields.find((x: { key: string }) => x.key === 'full_name')).toMatchObject({ answered: 1, total: 2 });
  });

  it('background jobs respect a deactivated project (exports stop, notifications are skipped)', async () => {
    const P = await createProject(root);
    const f = await publishedForm(P, schemaOf(BASIC_FIELDS));
    await submitAnonymous(P, f.slug, { full_name: 'Job Person', email: 'job@example.test', technology: 'java' });
    const me = (await call('get', '/manage/context', P.token)).body.data.user.id;
    const job = await withSystem((db) =>
      db.query(`INSERT INTO export_jobs (project_id, form_id, requested_by, format, params, expires_at) VALUES ($1, $2, $3, 'CSV', $4, now() + interval '1 hour') RETURNING id`, [P.id, f.id, me, JSON.stringify({ formId: f.id, format: 'CSV', columns: ['@number'], filters: [], trash: false })]),
    );
    await withSystem((db) => db.query(`INSERT INTO notification_logs (project_id, event, dedupe_key, recipient, subject, body_html, body_text) VALUES ($1, 'SUBMITTED', 'x-1', 'held@example.test', 's', 'b', 'b')`, [P.id]));
    await call('patch', `/platform/projects/${P.id}`, root).send({ status: 'INACTIVE' });
    await runExports();
    await deliverDue();
    const states = await withSystem(async (db) => ({
      job: (await db.query(`SELECT status, error FROM export_jobs WHERE id = $1`, [job.rows[0].id])).rows[0],
      log: (await db.query(`SELECT status FROM notification_logs WHERE recipient = 'held@example.test'`)).rows[0],
    }));
    expect(states.job).toMatchObject({ status: 'FAILED', error: 'The project is not active' });
    expect(states.log.status).toBe('SKIPPED');
    expect(testOutbox.some((m) => m.to === 'held@example.test')).toBe(false);
  });

  it('candidate password resets use the project wording with the code added by the server', async () => {
    const f = await publishedForm(A, schemaOf(BASIC_FIELDS), {}, { slug: unique('acct'), authMode: 'ACCOUNT' });
    const base = `/public/p/${A.slug}/${f.slug}`;
    await call('post', `${base}/auth/register`).send({ name: 'Reset Me', email: 'resetme@example.test', password: 'Candidate123' });
    await call('post', `${base}/auth/verify`).send({ email: 'resetme@example.test', code: lastCode('resetme@example.test') });
    await withSystem((db) => db.query(`UPDATE candidates SET otp_sent_at = now() - interval '5 minutes' WHERE email = 'resetme@example.test'`));
    testOutbox.length = 0;
    await call('post', `${base}/auth/otp`).send({ email: 'resetme@example.test', purpose: 'reset' });
    /* The welcome e-mail of the registration is delivered in the background and may arrive in between. */
    const mail = testOutbox.filter((m) => m.to === 'resetme@example.test').find((m) => /reset/i.test(m.subject));
    expect(mail?.subject).toBe('Internship: your password reset code');
    expect(mail?.text).toMatch(/\b\d{6}\b/);
  });

  it('configured safe limits are applied to schemas', () => {
    const issues = schemaIssues(schemaOf(BASIC_FIELDS), { masterLists: new Map(), publishedKeys: new Map(), limits: { pages: 1, fields: 2 } });
    expect(issues.some((i) => /at most 2 fields/.test(i.message))).toBe(true);
  });

  it('uploads are scanned where a scanner is configured (infected refused, clean accepted)', async () => {
    let verdict = 'stream: Eicar-Test-Signature FOUND';
    const server = net.createServer((s) => {
      s.on('data', (d) => {
        if (d.length >= 4 && d.subarray(d.length - 4).readUInt32BE(0) === 0) s.end(`${verdict}\0`);
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as net.AddressInfo).port;
    const mutable = env as unknown as { CLAMAV_HOST?: string; CLAMAV_PORT: number };
    mutable.CLAMAV_HOST = '127.0.0.1';
    mutable.CLAMAV_PORT = port;
    try {
      const f = await publishedForm(A, schemaOf([BASIC_FIELDS[0]!, { id: 'd', key: 'doc', type: 'file', label: 'Document' }]), {}, { slug: unique('scan') });
      const a = await anonymousApplication(A, f.slug);
      const up = () => supertest(app).post(`${API}${a.base}/files`).set(a.headers).field('fieldKey', 'doc').attach('file', Buffer.from('%PDF-1.4\n%x\n'), 'doc.pdf');
      const bad = await up();
      expect(bad.status).toBe(422);
      expect(bad.body.error.details[0].message).toMatch(/refused by the security check/);
      verdict = 'stream: OK';
      expect((await up()).status).toBe(201);
    } finally {
      mutable.CLAMAV_HOST = undefined;
      server.close();
    }
  });
});
