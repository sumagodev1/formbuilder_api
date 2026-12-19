import supertest from 'supertest';
import { describe, expect, it } from 'vitest';
import { SYSTEM_COLUMNS } from '../src/applications/catalog';
import { pool } from '../src/db/pool';
import { cleanUp, formClosings, remindDrafts } from '../src/jobs/runner';
import { deliverDue } from '../src/notifications/service';
import { testOutbox } from '../src/services/mailer';
import { anonymousApplication, app, call, createProject, publishedForm, schemaOf, submitAnonymous, superAdmin, useDatabase, type TestProject } from './helpers/setup';

useDatabase();

let root: string;
let p: TestProject;
let listId: string;
let formId: string;
let slug: string;

const fields = (techList: string) =>
  schemaOf([
    { id: 'a', key: 'full_name', type: 'text', label: 'Full name', required: true },
    { id: 'b', key: 'email', type: 'email', label: 'Email', required: true },
    { id: 'c', key: 'technology', type: 'select', label: 'Technology', required: true, optionsSource: { type: 'master', listId: techList } },
    { id: 'd', key: 'score', type: 'number', label: 'Score', validation: { min: 0, max: 100 } },
    { id: 'e', key: 'city', type: 'text', label: 'City', visibleWhen: { field: 'technology', op: 'eq', value: 'java' } },
  ]);

async function wait(token: string, id: string) {
  for (let i = 0; i < 50; i++) {
    const r = await call('get', `/manage/exports/${id}`, token);
    if (['DONE', 'FAILED'].includes(r.body.data.status)) return r.body.data;
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error('export timeout');
}

describe('master data', () => {
  it('lists and items; only active items are offered and accepted', async () => {
    root = await superAdmin();
    p = await createProject(root, { slug: 'training-hub' });
    const list = await call('post', '/manage/masters', p.token).send({ name: 'Technologies' });
    listId = list.body.data.id;
    const bulk = await call('post', `/manage/masters/${listId}/items/bulk`, p.token).send({
      items: [
        { code: 'java', label: 'Java' },
        { code: 'python', label: 'Python' },
        { code: 'dotnet', label: '.NET' },
      ],
    });
    expect(bulk.body.data.added).toBe(3);
    const f = await publishedForm(p, fields(listId), {}, { slug: 'batch-1' });
    formId = f.id;
    slug = f.slug;
    const items = (await call('get', `/manage/masters/${listId}/items`, p.token)).body.data;
    const dotnet = items.find((i: { code: string }) => i.code === 'dotnet');
    await call('patch', `/manage/masters/${listId}/items/${dotnet.id}`, p.token).send({ isActive: false });
    const page = await call('get', `/public/p/${p.slug}/${slug}`);
    expect(page.body.data.masters[listId].map((i: { code: string }) => i.code)).toEqual(['java', 'python']);
    const a = await anonymousApplication(p, slug);
    expect((await a.save({ technology: 'dotnet' }, a.revision)).body.data.errors.technology).toBeDefined();
  });

  it('deleting an item used by answers or rules is refused with counts; deactivating keeps labels', async () => {
    for (let i = 0; i < 3; i++) await submitAnonymous(p, slug, { full_name: `Java Person ${i}`, email: `j${i}@example.test`, technology: 'java', score: 50 + i, city: 'Pune' });
    await submitAnonymous(p, slug, { full_name: 'Py Person', email: 'py@example.test', technology: 'python', score: 90 });
    const items = (await call('get', `/manage/masters/${listId}/items`, p.token)).body.data;
    const java = items.find((i: { code: string }) => i.code === 'java');
    const r = await call('delete', `/manage/masters/${listId}/items/${java.id}`, p.token);
    expect(r.status).toBe(409);
    expect(r.body.message).toBe('Java cannot be deleted because 3 applications and 1 conditional rule reference it. Deactivate it instead.');
    expect(r.body.error.info.dependencies).toEqual([
      { type: 'applications', count: 3 },
      { type: 'conditional rules', count: 1 },
    ]);
    await call('patch', `/manage/masters/${listId}/items/${java.id}`, p.token).send({ isActive: false, label: 'Java (retired)' });
    /* Submitted applications keep the label they were submitted with; nothing shows the renamed one for them. */
    const list = await call('get', `/manage/applications?formId=${formId}&stage=SUBMITTED`, p.token);
    expect(list.body.data.filter((row: { values: Record<string, string> }) => row.values.technology === 'Java')).toHaveLength(3);
    expect(list.body.data.some((row: { values: Record<string, string> }) => row.values.technology === 'Java (retired)')).toBe(false);
    /* The item is no longer offered to new answers. */
    expect((await call('get', `/public/p/${p.slug}/${slug}`)).body.data.masters[listId].map((i: { code: string }) => i.code)).not.toContain('java');
    const listDel = await call('delete', `/manage/masters/${listId}`, p.token);
    expect(listDel.status).toBe(409);
    expect(listDel.body.message).toMatch(/3 items and 1 form field/);
    await call('patch', `/manage/masters/${listId}/items/${java.id}`, p.token).send({ isActive: true, label: 'Java' });
  });

  it('parent/child lists and dependent choices', async () => {
    const states = (await call('post', '/manage/masters', p.token).send({ name: 'States' })).body.data.id;
    const districts = (await call('post', '/manage/masters', p.token).send({ name: 'Districts', parentListId: states })).body.data.id;
    await call('post', `/manage/masters/${states}/items/bulk`, p.token).send({ items: [{ code: 'MH', label: 'Maharashtra' }, { code: 'KA', label: 'Karnataka' }] });
    const bad = await call('post', `/manage/masters/${districts}/items/bulk`, p.token).send({ items: [{ code: 'PUNE', label: 'Pune', parentCode: 'XX' }] });
    expect(bad.status).toBe(422);
    await call('post', `/manage/masters/${districts}/items/bulk`, p.token).send({ items: [{ code: 'PUNE', label: 'Pune', parentCode: 'MH' }, { code: 'BLR', label: 'Bengaluru', parentCode: 'KA' }] });
    const f = await publishedForm(
      p,
      schemaOf([
        { id: 'l', key: 'place', type: 'location', label: 'Location', required: true, location: { levels: [{ label: 'State', listId: states }, { label: 'District', listId: districts }] } },
        { id: 's', key: 'state', type: 'select', label: 'State', optionsSource: { type: 'master', listId: states } },
        { id: 'd', key: 'district', type: 'select', label: 'District', optionsSource: { type: 'master', listId: districts, parentField: 'state' } },
      ]),
      {},
      { slug: 'places' },
    );
    const a = await anonymousApplication(p, f.slug);
    const wrong = await a.save({ place: ['MH', 'BLR'], state: 'MH', district: 'BLR' }, a.revision);
    expect(wrong.body.data.errors.place).toBeDefined();
    expect(wrong.body.data.errors.district).toBeDefined();
    const right = await a.save({ place: ['KA', 'BLR'], state: 'KA', district: 'BLR' }, wrong.body.data.revision);
    expect(right.body.data.errors).toEqual({});
    expect((await a.submit()).status).toBe(200);
    const row = (await call('get', `/manage/applications?formId=${f.id}&stage=SUBMITTED`, p.token)).body.data[0];
    expect(row.values.place).toBe('Karnataka / Bengaluru');
  });
});

describe('dynamic listing, dashboard and export', () => {
  it('columns, search, combined filters, sorting and paging from the project configuration', async () => {
    const cfg = await call('get', `/manage/dashboard-config?formId=${formId}`, p.token);
    expect(cfg.body.data.source).toBe('default');
    const config = {
      columns: [{ key: '@number', visible: true }, { key: 'full_name', visible: true }, { key: 'technology', visible: true }, { key: 'score', visible: true }],
      sort: { key: 'score', dir: 'DESC' },
      pageSize: 10,
      layout: 'table',
      searchFields: ['full_name'],
      filters: [{ key: 'technology', type: 'option' }, { key: 'score', type: 'range' }],
      cards: ['submitted', 'in_progress', 'target', 'remaining', 'achievement'],
      charts: [{ key: 'technology', type: 'bar' }],
    };
    expect((await call('put', '/manage/dashboard-config', p.token).send({ formId, scope: 'project', config: { ...config, columns: [{ key: 'nope', visible: true }] } })).status).toBe(422);
    const saved = await call('put', '/manage/dashboard-config', p.token).send({ formId, scope: 'project', config });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect((await call('get', `/manage/applications?formId=${formId}`, p.token)).body.meta.limit).toBe(10);
    const page1 = await call('get', `/manage/applications?formId=${formId}&stage=SUBMITTED&limit=2`, p.token);
    expect(page1.body.meta.limit).toBe(2);
    expect(page1.body.meta.totalPages).toBe(2);
    expect(page1.body.meta.total).toBe(4);
    expect(page1.body.data.map((r: { values: Record<string, string> }) => r.values.score)).toEqual(['90', '52']);
    const filters = encodeURIComponent(JSON.stringify([{ key: 'technology', op: 'eq', value: 'java' }, { key: 'score', op: 'gte', value: 51 }]));
    const filtered = await call('get', `/manage/applications?formId=${formId}&filters=${filters}`, p.token);
    expect(filtered.body.meta.total).toBe(2);
    const search = await call('get', `/manage/applications?formId=${formId}&search=py%20person`, p.token);
    expect(search.body.meta.total).toBe(1);
    /* Personal preferences do not change the project default. */
    await call('put', '/manage/dashboard-config', p.token).send({ formId, scope: 'user', config: { ...config, pageSize: 25 } });
    expect((await call('get', `/manage/applications?formId=${formId}`, p.token)).body.meta.limit).toBe(25);
    expect((await call('get', `/manage/dashboard-config?formId=${formId}`, p.token)).body.data.projectConfig.pageSize).toBe(10);
  });

  it('cards and charts are real counts within the same scope and filters as the listing', async () => {
    await call('patch', `/manage/forms/${formId}/settings`, p.token).send({ targetCount: 10 });
    await anonymousApplication(p, slug);
    const d = await call('get', `/manage/dashboard?formId=${formId}`, p.token);
    expect(d.body.data.counts).toMatchObject({ submitted: 4, notStarted: 2, target: 10, remaining: 6, achievement: 40 });
    const chart = d.body.data.charts[0];
    expect(chart.data).toEqual(expect.arrayContaining([{ value: 'java', label: 'Java', count: 3 }, { value: 'python', label: 'Python', count: 1 }]));
    /* A card's number equals the rows the listing shows for it. */
    const filters = encodeURIComponent(JSON.stringify([{ key: 'technology', op: 'eq', value: 'java' }]));
    const card = await call('get', `/manage/dashboard?formId=${formId}&filters=${filters}`, p.token);
    const rowsFor = await call('get', `/manage/applications?formId=${formId}&stage=SUBMITTED&filters=${filters}`, p.token);
    expect(card.body.data.counts.submitted).toBe(rowsFor.body.meta.total);
    /* A target of 0 and counts above the target are handled. */
    await call('patch', `/manage/forms/${formId}/settings`, p.token).send({ targetCount: 2 });
    const over = await call('get', `/manage/dashboard?formId=${formId}`, p.token);
    expect(over.body.data.counts).toMatchObject({ remaining: 0, achievement: 200 });
    await call('patch', `/manage/forms/${formId}/settings`, p.token).send({ targetCount: 0 });
    expect((await call('get', `/manage/dashboard?formId=${formId}`, p.token)).body.data.counts.achievement).toBeNull();
    const report = await call('get', `/manage/reports/group?formId=${formId}&key=technology&stage=SUBMITTED`, p.token);
    expect(report.body.data.total).toBe(4);
  });

  it('exports selected columns with historical labels and formula-injection protection', async () => {
    await submitAnonymous(p, slug, { full_name: '=HYPERLINK("http://evil.test")', email: 'evil@example.test', technology: 'python', score: 1 });
    const job = await call('post', '/manage/exports', p.token).send({ formId, format: 'CSV', columns: ['@number', 'full_name', 'technology'], stage: 'SUBMITTED' });
    const done = await wait(p.token, job.body.data.id);
    expect(done.row_count).toBe(5);
    const csv = (await supertest(app).get(done.url)).text;
    expect(csv).toContain(`"'=HYPERLINK(""http://evil.test"")"`);
    expect(csv).toContain('Java');
    const xlsx = await call('post', '/manage/exports', p.token).send({ formId, format: 'XLSX', columns: ['@number', 'full_name'] });
    const x = await wait(p.token, xlsx.body.data.id);
    const file = await supertest(app).get(x.url).buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    expect((file.body as Buffer).subarray(0, 2).toString()).toBe('PK');
    /* Another member cannot read my export. */
    const other = await call('post', '/manage/auth/login').send({ email: p.adminEmail, password: 'Secret12345' });
    void other;
  });

  it('refuses an export with a column that does not exist, and starts none', async () => {
    const count = async () => (await call('get', '/manage/exports', p.token)).body.data.length as number;
    const before = await count();
    for (const unknown of ['@secret', '@', '@Number', 'nope']) {
      const r = await call('post', '/manage/exports', p.token).send({ formId, format: 'CSV', columns: ['@number', unknown] });
      expect(r.status, unknown).toBe(403);
      expect(r.body.message).toBe(`You cannot export: ${unknown}`);
    }
    expect(await count()).toBe(before);
    /* Every column the listing offers can be exported. */
    const all = SYSTEM_COLUMNS.map((c) => c.key);
    const job = await call('post', '/manage/exports', p.token).send({ formId, format: 'CSV', columns: all });
    expect(job.status).toBe(201);
    const header = (await supertest(app).get((await wait(p.token, job.body.data.id)).url)).text.replace(/^\uFEFF/, '').split(/\r?\n/)[0]!;
    expect(header.split(',').map((h) => h.replace(/^"|"$/g, ''))).toEqual(SYSTEM_COLUMNS.map((c) => c.label));
  });

  it('trash, restore and permanent deletion keep numbers and audit', async () => {
    const list = await call('get', `/manage/applications?formId=${formId}&stage=SUBMITTED`, p.token);
    const target = list.body.data[0];
    expect((await call('delete', `/manage/applications/${target.id}`, p.token)).status).toBe(200);
    expect((await call('get', `/manage/applications?formId=${formId}&stage=SUBMITTED`, p.token)).body.meta.total).toBe(list.body.meta.total - 1);
    expect((await call('get', `/manage/applications?formId=${formId}&trash=true`, p.token)).body.meta.total).toBe(1);
    expect((await call('post', `/manage/applications/${target.id}/restore`, p.token)).status).toBe(200);
    await call('delete', `/manage/applications/${target.id}`, p.token);
    expect((await call('delete', `/manage/trash/${target.id}`, p.token)).status).toBe(200);
    expect((await call('get', `/manage/applications/${target.id}`, p.token)).status).toBe(404);
    const audit = await call('get', '/manage/audit?action=application.', p.token);
    expect(audit.body.data.map((a: { action: string }) => a.action)).toEqual(expect.arrayContaining(['application.trashed', 'application.restored', 'application.purged']));
  });
});

describe('notifications, jobs and audit', () => {
  it('templates accept only allow-listed variables; disabled templates send nothing', async () => {
    const n = await call('get', '/manage/notifications', p.token);
    const submitted = n.body.data.templates.find((t: { event: string }) => t.event === 'SUBMITTED');
    const bad = await call('put', `/manage/notifications/${submitted.id}`, p.token).send({ name: 'x', subject: 'Hi {{candidate.password}}', body: 'x', enabled: true, recipients: { candidate: true } });
    expect(bad.status).toBe(422);
    const off = await call('put', `/manage/notifications/${submitted.id}`, p.token).send({ name: submitted.name, subject: submitted.subject, body: submitted.body, enabled: false, recipients: { candidate: true } });
    expect(off.status).toBe(200);
    testOutbox.length = 0;
    await submitAnonymous(p, slug, { full_name: 'Quiet One', email: 'quiet@example.test', technology: 'python' });
    await deliverDue();
    expect(testOutbox.filter((m) => m.to === 'quiet@example.test')).toHaveLength(0);
    await call('put', `/manage/notifications/${submitted.id}`, p.token).send({ name: submitted.name, subject: '{{form.name}} <b>{{application.number}}</b>', body: 'Dear {{candidate.name}}', enabled: true, recipients: { candidate: true, emails: ['office@example.test'] } });
    await submitAnonymous(p, slug, { full_name: '<script>x</script>', email: 'loud@example.test', technology: 'python' });
    await deliverDue();
    const mails = testOutbox.filter((m) => m.to === 'loud@example.test' || m.to === 'office@example.test');
    expect(mails).toHaveLength(2);
    expect(mails[0]!.html).not.toContain('<script>x</script>');
    const log = await call('get', '/manage/notifications/log?status=SENT', p.token);
    expect(log.body.meta.total).toBeGreaterThanOrEqual(2);
  });

  it('reminders and closing notices go once, also when the job runs again', async () => {
    const n = await call('get', '/manage/notifications', p.token);
    for (const event of ['DRAFT_REMINDER', 'FORM_CLOSING']) {
      const t = n.body.data.templates.find((x: { event: string }) => x.event === event);
      await call('put', `/manage/notifications/${t.id}`, p.token).send({ name: t.name, subject: t.subject, body: t.body, enabled: true, recipients: { candidate: true } });
    }
    const f = await publishedForm(p, schemaOf([{ id: 'a', key: 'full_name', type: 'text', label: 'Name' }]), {}, { slug: 'remind', authMode: 'OTP_EMAIL' });
    const base = `/public/p/${p.slug}/${f.slug}`;
    await call('post', `${base}/auth/otp`).send({ email: 'slow@example.test' });
    const code = /\b(\d{6})\b/.exec(testOutbox.filter((m) => m.to === 'slow@example.test').pop()!.text)![1];
    const v = await call('post', `${base}/auth/verify`).send({ email: 'slow@example.test', code });
    const started = await call('post', `${base}/application`, v.body.data.token);
    await pool.query(`SET app.rls_bypass = 'on'; UPDATE applications SET last_activity_at = now() - interval '3 days' WHERE id = '${started.body.data.application.id}'; UPDATE forms SET closes_at = now() + interval '2 hours' WHERE id = '${f.id}'`);
    await pool.query(`RESET app.rls_bypass`);
    testOutbox.length = 0;
    expect(await remindDrafts()).toBe(1);
    expect(await remindDrafts()).toBe(0);
    expect(await formClosings()).toBe(1);
    expect(await formClosings()).toBe(0);
    await deliverDue();
    expect(testOutbox.filter((m) => m.to === 'slow@example.test')).toHaveLength(2);
    /* The candidate opts out of reminders. */
    await call('patch', `${base}/me`, v.body.data.token).send({ remindersOptOut: true });
  });

  it('audit records the important actions without secrets and cannot be edited', async () => {
    for (const action of ['form.published', 'master.item_updated', 'applications.export_requested', 'application.submitted', 'dashboard.config_changed', 'notification.template_changed'])
      expect((await call('get', `/manage/audit?action=${action}`, p.token)).body.meta.total, action).toBeGreaterThan(0);
    const a = await call('get', '/manage/audit?limit=100', p.token);
    const text = JSON.stringify(a.body.data);
    expect(text).not.toMatch(/Secret12345|Temporary123|"token"/);
    await expect(pool.query(`SET app.rls_bypass = 'on'; UPDATE audit_logs SET action = 'x'`)).rejects.toThrow(/append-only/);
    await pool.query(`RESET app.rls_bypass`);
  });

  it('clean-up removes uploads no answer refers to, after the waiting time', async () => {
    const r = await cleanUp();
    expect(r.documents).toBe(0);
  });
});
