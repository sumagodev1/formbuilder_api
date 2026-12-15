import supertest from 'supertest';
import { describe, expect, it } from 'vitest';
import { pdfText, TABLE_MAX_COLUMNS, toPdf } from '../src/lib/pdf';
import { app, BASIC_FIELDS, call, createProject, memberWith, publishedForm, schemaOf, submitAnonymous, superAdmin, useDatabase } from './helpers/setup';

useDatabase();

/* A response body as bytes. */
const binary = (r: supertest.Test) =>
  r.buffer(true).parse((res, cb) => {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
  });

/* The text an uncompressed PDF shows (the standard font writes it as hex strings in TJ operators). */
const shown = (pdf: Buffer) =>
  [...pdf.toString('latin1').matchAll(/\[([^\]]*)\]\s*TJ/g)]
    .map((m) => [...m[1]!.matchAll(/<([0-9a-fA-F]*)>/g)].map((h) => Buffer.from(h[1]!, 'hex').toString('latin1')).join(''))
    .join('\n');
const pageCount = (pdf: Buffer) => (pdf.toString('latin1').match(/\/Type \/Page\b/g) ?? []).length;

async function waitExport(token: string, id: string) {
  for (let i = 0; i < 50; i++) {
    const r = await call('get', `/manage/exports/${id}`, token);
    if (r.body.data.status === 'DONE' || r.body.data.status === 'FAILED') return r.body.data;
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error('export did not finish');
}

describe('PDF writer', () => {
  it('prints a table with its title and rows, the header row again on each page, and page numbers', async () => {
    const body = Array.from({ length: 120 }, (_, i) => [`APP-${i + 1}`, `Person ${i + 1}`, 'Pune']);
    const pdf = await toPdf({ title: 'Admissions: applications', about: ['120 applications'], header: ['Number', 'Name', 'City'], body, footer: 'Smoke project' }, { compress: false });
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    const text = shown(pdf);
    expect(text).toContain('Admissions: applications');
    expect(text).toContain('Person 1\n');
    expect(text).toContain('Person 120');
    const pages = pageCount(pdf);
    expect(pages).toBeGreaterThan(1);
    expect(text.split('\n').filter((l) => l === 'Number')).toHaveLength(pages);
    expect(text).toContain(`Page ${pages} of ${pages}`);
  });

  it(`lays out more than ${TABLE_MAX_COLUMNS} columns one record per block`, async () => {
    const header = ['Number', ...Array.from({ length: 13 }, (_, i) => `Question ${i + 1}`)];
    const body = [1, 2, 3].map((n) => [`APP-${n}`, ...header.slice(1).map((_, i) => `Answer ${n}.${i + 1}`)]);
    const text = shown(await toPdf({ title: 'Wide form', header, body }, { compress: false }));
    expect(text).toContain('1. APP-1');
    expect(text).toContain('3. APP-3');
    expect(text).toContain('Question 13');
    expect(text).toContain('Answer 3.13');
    expect(text.split('\n')).not.toContain('Number');
  });

  it('prints with the standard font only what it carries', () => {
    expect(pdfText('राहुल Patil ₹500')).toBe('? Patil Rs.500');
    expect(pdfText('Zoë “quoted” — ok')).toBe('Zoë “quoted” — ok');
    expect(pdfText('two\r\nlines\tand a tab')).toBe('two\nlines and a tab');
  });
});

describe('Excel, PDF and CSV files', () => {
  it('exports applications as a PDF', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    const f = await publishedForm(p, schemaOf(BASIC_FIELDS));
    await submitAnonymous(p, f.slug, { full_name: 'Asha Rao', email: 'asha@example.test', technology: 'java' });
    await submitAnonymous(p, f.slug, { full_name: 'Ravi Kumar', email: 'ravi@example.test', technology: 'python' });
    const job = await call('post', '/manage/exports', p.token).send({ formId: f.id, format: 'PDF', columns: ['@number', 'full_name', 'technology'], stage: 'SUBMITTED' });
    expect(job.status, JSON.stringify(job.body)).toBe(201);
    const done = await waitExport(p.token, job.body.data.id);
    expect(done.status, done.error).toBe('DONE');
    expect(done.row_count).toBe(2);
    const file = await binary(supertest(app).get(done.url));
    expect(file.status).toBe(200);
    expect(file.headers['content-type']).toMatch(/^application\/pdf/);
    /* Downloaded, never shown inside the platform's origin. */
    expect(file.headers['content-disposition']).toMatch(/^attachment; filename="applications-\d{8}-\d{4}\.pdf"/);
    expect((file.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
    expect((await call('get', '/manage/exports', p.token)).body.data[0].format).toBe('PDF');
    expect((await call('post', '/manage/exports', p.token).send({ formId: f.id, format: 'DOCX', columns: ['@number'] })).status).toBe(422);
  });

  it('downloads a report as Excel, PDF or CSV, and records each download', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    const f = await publishedForm(p, schemaOf(BASIC_FIELDS));
    await submitAnonymous(p, f.slug, { full_name: 'Asha Rao', email: 'asha@example.test', technology: 'java' });
    await submitAnonymous(p, f.slug, { full_name: 'Ravi Kumar', email: 'ravi@example.test', technology: 'python' });
    const get = (format: string, token = p.token) => binary(call('get', `/manage/reports/group/download?formId=${f.id}&key=technology&stage=SUBMITTED&format=${format}`, token));

    const xlsx = await get('XLSX');
    expect(xlsx.status).toBe(200);
    expect(xlsx.headers['content-type']).toMatch(/^application\/vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet/);
    expect(xlsx.headers['content-disposition']).toMatch(/^attachment; filename="report-technology-\d{4}-\d{2}-\d{2}\.xlsx"$/);
    expect((xlsx.body as Buffer).subarray(0, 2).toString()).toBe('PK');

    const pdf = await get('PDF');
    expect(pdf.headers['content-type']).toMatch(/^application\/pdf/);
    expect((pdf.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');

    const csv = (await get('CSV')).body.toString('utf8') as string;
    expect(csv).toContain('Technology,Count,Share');
    expect(csv).toContain('Java,1,50%');
    expect(csv).toContain('Total,2,100%');

    expect((await call('get', `/manage/reports/group/download?formId=${f.id}&key=technology&format=DOCX`, p.token)).status).toBe(422);
    const outsider = await memberWith(p, []);
    expect((await get('PDF', outsider.token)).status).toBe(403);

    const log = (await call('get', '/manage/audit?kind=exports&limit=50', p.token)).body.data as { action: string; details: { format: string; field: string }; refs: Record<string, { kind: string }> }[];
    const downloads = log.filter((r) => r.action === 'report.downloaded');
    expect(downloads.map((r) => r.details.format).sort()).toEqual(['CSV', 'PDF', 'XLSX']);
    expect(downloads[0]!.details.field).toBe('Technology');
    expect(downloads[0]!.refs[f.id]).toMatchObject({ kind: 'form' });
  });
});
