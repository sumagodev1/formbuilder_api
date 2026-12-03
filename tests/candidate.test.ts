import { describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool';
import { testOutbox } from '../src/services/mailer';
import { testSms } from '../src/services/sms';
import { anonymousApplication, API, app, BASIC_FIELDS, call, createProject, lastCode, lastLink, publishedForm, schemaOf, submitAnonymous, superAdmin, useDatabase, type TestProject } from './helpers/setup';
import supertest from 'supertest';
import type { FormSchema } from '../src/engine';

useDatabase();

const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
const PDF = Buffer.from('%PDF-1.4\n%test\n', 'latin1');

const conditional: FormSchema = {
  schemaVersion: 1,
  pages: [
    {
      id: 'p1',
      title: 'Personal',
      sections: [
        {
          id: 's1',
          fields: [
            { id: 'a', key: 'full_name', type: 'text', label: 'Full name', required: true },
            { id: 'b', key: 'email', type: 'email', label: 'Email', required: true, validation: { unique: 'form' } },
            { id: 'c', key: 'employed', type: 'radio', label: 'Employed?', required: true, options: [{ value: 'yes', label: 'Yes' }, { value: 'no', label: 'No' }] },
            { id: 'd', key: 'employer', type: 'text', label: 'Employer', visibleWhen: { field: 'employed', op: 'eq', value: 'yes' }, requiredWhen: { field: 'employed', op: 'eq', value: 'yes' } },
            { id: 'e', key: 'dob', type: 'date', label: 'Date of birth', required: true },
            { id: 'f', key: 'age', type: 'calculated', label: 'Age', calc: { op: 'age', field: 'dob' } },
          ],
        },
      ],
    },
    {
      id: 'p2',
      title: 'Documents',
      sections: [{ id: 's2', fields: [{ id: 'g', key: 'resume', type: 'file', label: 'Resume', required: true, validation: { fileTypes: ['pdf'], maxSizeMb: 1 } }, { id: 'h', key: 'app_id', type: 'generated_id', label: 'Application ID' }] }],
    },
  ],
  eligibility: [{ id: 'el', when: { field: 'age', op: 'lt', value: 18 }, message: 'Applicants must be at least 18' }],
};

let root: string;
let p: TestProject;
let slug: string;

const upload = (path: string, headers: Record<string, string>, fieldKey: string, data: Buffer, name: string) => {
  let r = supertest(app).post(`${API}${path}/files`);
  for (const [k, v] of Object.entries(headers)) r = r.set(k, v);
  return r.field('fieldKey', fieldKey).attach('file', data, name);
};

describe('anonymous candidate flow', () => {
  it('starts, autosaves, resumes and refuses out-of-order saves', async () => {
    root = await superAdmin();
    p = await createProject(root, { slug: 'scholarship' });
    slug = (await publishedForm(p, conditional, {}, { slug: 'apply-2026' })).slug;
    const a = await anonymousApplication(p, slug);
    const s1 = await a.save({ full_name: 'Asha Rao' }, a.revision);
    expect(s1.status).toBe(200);
    expect(s1.body.data.progressPercent).toBeGreaterThan(0);
    /* An older revision (a late request, another tab) is refused with the current state. */
    const stale = await a.save({ full_name: 'Old value' }, a.revision);
    expect(stale.status).toBe(409);
    expect(stale.body.error.info.answers.full_name).toBe('Asha Rao');
    /* Resume with the token only. */
    const again = await a.get();
    expect(again.body.data.application.answers.full_name).toBe('Asha Rao');
    /* Without a token or with a wrong one: nothing. */
    expect((await call('get', a.base)).status).toBe(404);
    expect((await call('get', a.base, null, { 'X-Resume-Token': 'x'.repeat(43) })).status).toBe(404);
  });

  it('rejects unknown fields, keeps invalid values out, drops hidden answers, never takes calculated values', async () => {
    const a = await anonymousApplication(p, slug);
    const unknown = await a.save({ full_name: 'Asha', is_admin: true }, a.revision);
    expect(unknown.status).toBe(422);
    const r = await a.save({ full_name: 'Asha Rao', employed: 'maybe', email: 'not-an-email', age: 99 }, a.revision);
    expect(r.status).toBe(200);
    expect(r.body.data.errors.employed).toBeDefined();
    expect(r.body.data.errors.email).toBeDefined();
    expect(r.body.data.answers).toEqual({ full_name: 'Asha Rao' });
    const yes = await a.save({ employed: 'yes', employer: 'Acme', dob: '1999-05-05' }, r.body.data.revision);
    expect(yes.body.data.answers.employer).toBe('Acme');
    expect(yes.body.data.answers.age).toBeGreaterThanOrEqual(27);
    const no = await a.save({ employed: 'no' }, yes.body.data.revision);
    expect(no.body.data.answers.employer).toBeUndefined();
  });

  it('save & continue checks the page’s required fields', async () => {
    const a = await anonymousApplication(p, slug);
    const r = await call('post', `${a.base}/pages/p1`, null, a.headers).send({ answers: { full_name: 'Asha Rao', employed: 'yes' }, revision: a.revision });
    expect(r.status).toBe(422);
    const fields = r.body.error.details.map((d: { field: string }) => d.field);
    expect(fields).toEqual(expect.arrayContaining(['answers.email', 'answers.employer', 'answers.dob']));
  });

  it('uploads are checked by content, private, and only usable by their own application', async () => {
    const a = await anonymousApplication(p, slug);
    const fake = await upload(a.base, a.headers, 'resume', Buffer.from('MZ not a pdf'), 'cv.pdf');
    expect(fake.status).toBe(422);
    const png = await upload(a.base, a.headers, 'resume', PNG, 'cv.png');
    expect(png.status).toBe(422);
    const ok = await upload(a.base, a.headers, 'resume', PDF, 'cv.pdf');
    expect(ok.status).toBe(201);
    const docId = ok.body.data.id;
    /* Another application cannot claim the document. */
    const b = await anonymousApplication(p, slug);
    const steal = await b.save({ resume: [docId] }, b.revision);
    expect(steal.body.data.errors.resume).toBeDefined();
    expect(steal.body.data.answers.resume).toBeUndefined();
    /* Its own application can, and gets a short-lived link; nothing is reachable without it. */
    const mine = await a.save({ resume: [docId] }, a.revision);
    expect(mine.body.data.answers.resume).toEqual([docId]);
    const link = await call('get', `${a.base}/files/${docId}`, null, a.headers);
    expect(link.status).toBe(200);
    const file = await supertest(app).get(link.body.data.url);
    expect(file.status).toBe(200);
    expect(file.headers['cache-control']).toContain('no-store');
    expect((await call('get', `${b.base}/files/${docId}`, null, b.headers)).status).toBe(404);
    expect((await supertest(app).get(`${link.body.data.url.slice(0, -4)}AAAA`)).status).toBe(404);
  });

  it('final submission: complete, eligible, unique, idempotent, numbered and acknowledged', async () => {
    const a = await anonymousApplication(p, slug);
    const doc = await upload(a.base, a.headers, 'resume', PDF, 'cv.pdf');
    const young = await a.save({ full_name: 'Young One', email: 'young@example.test', employed: 'no', dob: '2015-01-01', resume: [doc.body.data.id] }, a.revision);
    const refused = await a.submit();
    expect(refused.status).toBe(422);
    expect(refused.body.message).toBe('Applicants must be at least 18');
    await a.save({ dob: '1990-01-01' }, young.body.data.revision);
    testOutbox.length = 0;
    const first = await a.submit({ idempotencyKey: 'submit-key-1' });
    expect(first.status).toBe(200);
    expect(first.body.data.number).toMatch(/^[A-Z0-9-]+-\d{6}$/);
    const second = await a.submit({ idempotencyKey: 'submit-key-1' });
    expect(second.status).toBe(200);
    expect(second.body.data.alreadySubmitted).toBe(true);
    expect(second.body.data.number).toBe(first.body.data.number);
    const view = await a.get();
    expect(view.body.data.application.status).toBe('SUBMITTED');
    expect(view.body.data.application.answers.app_id).toBe(first.body.data.number);
    expect((await a.save({ full_name: 'Changed' }, view.body.data.application.revision)).status).toBe(409);
    /* The receipt e-mail goes to the e-mail answer (once, deduplicated). */
    const { deliverDue } = await import('../src/notifications/service');
    await deliverDue();
    expect(testOutbox.filter((m) => m.to === 'young@example.test' && /received/.test(m.subject))).toHaveLength(1);

    /* The same e-mail cannot be used by another submitted application of the form. */
    const b = await anonymousApplication(p, slug);
    const doc2 = await upload(b.base, b.headers, 'resume', PDF, 'cv.pdf');
    await b.save({ full_name: 'Copy Cat', email: 'YOUNG@example.test', employed: 'no', dob: '1990-01-01', resume: [doc2.body.data.id] }, b.revision);
    const dup = await b.submit();
    expect(dup.status).toBe(422);
    expect(dup.body.error.details[0].message).toMatch(/already been used/);
  });

  it('e-mails a resume link that replaces the token', async () => {
    const a = await anonymousApplication(p, slug);
    const r = await call('post', `${a.base}/resume-link`, null, a.headers).send({ email: 'me@example.test' });
    expect(r.status).toBe(200);
    const token = lastLink('me@example.test');
    expect((await call('get', a.base, null, { 'X-Resume-Token': token })).status).toBe(200);
    expect((await a.get()).status).toBe(404);
  });
});

describe('candidate accounts', () => {
  it('ACCOUNT: register, verify e-mail, sign in, one application per candidate, tokens are project-bound', async () => {
    const f = await publishedForm(p, schemaOf(BASIC_FIELDS), {}, { slug: 'account-form', authMode: 'ACCOUNT' });
    const base = `/public/p/${p.slug}/${f.slug}`;
    expect((await call('post', `${base}/application`)).status).toBe(401);
    const reg = await call('post', `${base}/auth/register`).send({ name: 'Meera Joshi', email: 'meera@example.test', password: 'Candidate123' });
    expect(reg.status).toBe(201);
    const unverified = await call('post', `${base}/auth/login`).send({ email: 'meera@example.test', password: 'Candidate123' });
    expect(unverified.body.data.verification).toBe('email');
    const wrong = await call('post', `${base}/auth/verify`).send({ email: 'meera@example.test', code: '000000' });
    expect(wrong.status).toBe(422);
    const verified = await call('post', `${base}/auth/verify`).send({ email: 'meera@example.test', code: lastCode('meera@example.test') });
    expect(verified.status).toBe(200);
    const token = verified.body.data.token;
    const start = await call('post', `${base}/application`, token);
    expect(start.status).toBe(201);
    const again = await call('post', `${base}/application`, token);
    expect(again.body.data.application.id).toBe(start.body.data.application.id);
    const login = await call('post', `${base}/auth/login`).send({ email: 'meera@example.test', password: 'Candidate123' });
    expect(login.body.data.token).toBeTruthy();
    /* The token of this project is not a candidate of another project. */
    const other = await createProject(root);
    const otherForm = await publishedForm(other, schemaOf(BASIC_FIELDS), {}, { authMode: 'ACCOUNT' });
    expect((await call('get', `/public/p/${other.slug}/${otherForm.slug}/application`, token)).status).toBe(401);
    /* The dashboard counts the registered candidate. */
    const dash = await call('get', `/manage/dashboard?formId=${f.id}`, p.token);
    expect(dash.body.data.counts.registered).toBe(1);
    expect(dash.body.data.counts.notStarted).toBe(1);
  });

  it('OTP_EMAIL and OTP_MOBILE: a code signs the candidate in; wrong codes count', async () => {
    const e = await publishedForm(p, schemaOf(BASIC_FIELDS), {}, { slug: 'otp-mail', authMode: 'OTP_EMAIL' });
    const base = `/public/p/${p.slug}/${e.slug}`;
    expect((await call('post', `${base}/auth/otp`).send({ email: 'ravi@example.test' })).status).toBe(200);
    expect((await call('post', `${base}/auth/otp`).send({ email: 'ravi@example.test' })).status).toBe(429);
    const code = lastCode('ravi@example.test');
    for (let i = 0; i < 5; i++) await call('post', `${base}/auth/verify`).send({ email: 'ravi@example.test', code: code === '111111' ? '222222' : '111111' });
    const spent = await call('post', `${base}/auth/verify`).send({ email: 'ravi@example.test', code });
    expect(spent.status).toBe(422);
    expect(spent.body.message).toMatch(/expired/);

    const m = await publishedForm(p, schemaOf(BASIC_FIELDS), {}, { slug: 'otp-sms', authMode: 'OTP_MOBILE' });
    const mb = `/public/p/${p.slug}/${m.slug}`;
    testSms.length = 0;
    expect((await call('post', `${mb}/auth/otp`).send({ mobile: '+91 98765 43210' })).status).toBe(200);
    const sms = lastCode('9876543210');
    const ok = await call('post', `${mb}/auth/verify`).send({ mobile: '9876543210', code: sms });
    expect(ok.status).toBe(200);
    expect(ok.body.data.candidate.mobile).toBe('9876543210');
  });

  it('editing after submission only where the form allows it, with history', async () => {
    const locked = await publishedForm(p, schemaOf(BASIC_FIELDS), {}, { slug: 'no-edit' });
    const s = await submitAnonymous(p, locked.slug, { full_name: 'Asha Rao', email: 'asha@example.test', technology: 'java' });
    const g = await s.get();
    expect((await call('put', `${s.base}/submitted`, null, s.headers).send({ answers: { full_name: 'Asha R.' }, revision: g.body.data.application.revision })).status).toBe(403);

    const open = await publishedForm(p, schemaOf(BASIC_FIELDS), { allowEditAfterSubmit: true }, { slug: 'can-edit' });
    const t = await submitAnonymous(p, open.slug, { full_name: 'Asha Rao', email: 'asha@example.test', technology: 'java' });
    const g2 = await t.get();
    const edit = await call('put', `${t.base}/submitted`, null, t.headers).send({ answers: { technology: 'python' }, revision: g2.body.data.application.revision });
    expect(edit.status).toBe(200);
    const detail = await call('get', `/manage/applications/${t.id}`, p.token);
    expect(detail.body.data.history[0].kind).toBe('EDITED');
  });

  it('drafts are not counted as submissions; the project submission limit is enforced', async () => {
    const q = await createProject(root);
    await call('patch', `/platform/projects/${q.id}`, root).send({ maxSubmissions: 1 });
    const f = await publishedForm(q, schemaOf(BASIC_FIELDS));
    await anonymousApplication(q, f.slug);
    await submitAnonymous(q, f.slug, { full_name: 'One Person', email: 'one@example.test', technology: 'java' });
    const second = await anonymousApplication(q, f.slug);
    await second.save({ full_name: 'Two Person', email: 'two@example.test', technology: 'java' }, second.revision);
    const r = await second.submit();
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('LIMIT_REACHED');
    const dash = await call('get', `/manage/dashboard?formId=${f.id}`, q.token);
    expect(dash.body.data.counts.submitted).toBe(1);
    expect(dash.body.data.counts.inProgress).toBe(1);
    expect(dash.body.data.counts.notStarted).toBe(1);
    void pool;
  });
});
