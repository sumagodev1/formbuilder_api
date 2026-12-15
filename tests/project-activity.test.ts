import { describe, expect, it } from 'vitest';
import { anonymousApplication, BASIC_FIELDS, call, createProject, PASSWORD, publishedForm, schemaOf, superAdmin, unique, useDatabase } from './helpers/setup';

useDatabase();

interface Row {
  action: string;
  actor_kind: string;
  actor_id: string | null;
  resource_id: string | null;
  details: Record<string, unknown> | null;
  refs: Record<string, { kind: string; name?: string; email?: string; formName?: string }>;
  field_labels: Record<string, string>;
}

describe('project activity log', () => {
  it('names what each record is about, records only what changed, and never names an applicant', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    const log = async (q = '') => {
      const r = await call('get', `/manage/audit?limit=100${q}`, p.token);
      expect(r.status).toBe(200);
      return r.body.data as Row[];
    };

    const f = await publishedForm(p, schemaOf(BASIC_FIELDS), {}, { name: `Admissions ${unique()}` });
    const formName = (await call('get', `/manage/forms/${f.id}`, p.token)).body.data.name as string;

    /* Form settings: the page sends every field; only the target changed. */
    const form = (await call('get', `/manage/forms/${f.id}`, p.token)).body.data;
    expect((await call('patch', `/manage/forms/${f.id}/settings`, p.token).send({ name: form.name, description: form.description, targetCount: 25 })).status).toBe(200);
    const settings = (await log('&kind=forms')).find((r) => r.action === 'form.settings_changed')!;
    expect(settings.details?.changed).toEqual(['targetCount']);
    expect(settings.refs[f.id]).toMatchObject({ kind: 'form', name: formName });

    /* Project settings sent back unchanged change nothing. */
    const project = (await call('get', '/manage/settings', p.token)).body.data;
    expect((await call('patch', '/manage/settings', p.token).send({ name: project.name, timezone: project.timezone })).status).toBe(200);
    expect((await log('&kind=settings')).find((r) => r.action === 'project.settings_changed')!.details?.changed).toEqual([]);

    /* A member invited: named, with the names of their roles. */
    const roles = (await call('get', '/manage/roles', p.token)).body.data as { id: string; name: string; system_key: string | null }[];
    const role = roles.find((r) => r.system_key !== 'project_admin') ?? roles[0]!;
    const invited = await call('post', '/manage/members', p.token).send({ name: 'Ravi Kumar', email: `${unique('ravi')}@example.test`, mode: 'password', password: PASSWORD, roleIds: [role.id] });
    expect(invited.status).toBe(201);
    const added = (await log('&kind=team')).find((r) => r.action === 'member.invited')!;
    expect(added.refs[added.resource_id!]).toMatchObject({ kind: 'member', name: 'Ravi Kumar' });
    expect(added.refs[role.id]).toMatchObject({ kind: 'role', name: role.name });

    /* An applicant's actions: by kind, with the form named, and no applicant's name or e-mail anywhere. */
    await anonymousApplication(p, f.slug);
    const byApplicants = await call('get', '/manage/audit?actorKind=CANDIDATE&limit=100', p.token);
    const started = (byApplicants.body.data as Row[]).find((r) => r.action === 'application.started')!;
    expect(started.actor_kind).toBe('CANDIDATE');
    expect(started.refs[f.id]).toMatchObject({ kind: 'form', name: formName });
    expect(JSON.stringify(byApplicants.body.data)).not.toMatch(/"email"/);

    /* Search by the name of a form; filter by person and by time. */
    expect((await log(`&search=${encodeURIComponent(formName)}`)).some((r) => r.action === 'form.settings_changed')).toBe(true);
    const me = settings.actor_id!;
    const mine = await log(`&actorId=${me}`);
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.every((r) => r.actor_id === me)).toBe(true);
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString();
    expect(await log(`&from=${encodeURIComponent(tomorrow)}`)).toEqual([]);

    const people = (await call('get', '/manage/audit/people', p.token)).body.data as { id: string; label: string }[];
    expect(people.map((x) => x.id)).toContain(me);

    expect((await call('get', '/manage/audit?kind=everything', p.token)).status).toBe(422);
  });

  it('records an export download only when the file is asked for, not while the export is being checked', async () => {
    const root = await superAdmin();
    const p = await createProject(root);
    const f = await publishedForm(p, schemaOf(BASIC_FIELDS));
    await anonymousApplication(p, f.slug);
    const job = await call('post', '/manage/exports', p.token).send({ formId: f.id, format: 'CSV', columns: ['@number'] });
    expect(job.status, JSON.stringify(job.body)).toBe(201);
    const id = job.body.data.id as string;
    let status = '';
    for (let i = 0; i < 50 && status !== 'DONE' && status !== 'FAILED'; i++) {
      status = (await call('get', `/manage/exports/${id}`, p.token)).body.data.status;
      if (status !== 'DONE') await new Promise((res) => setTimeout(res, 100));
    }
    expect(status).toBe('DONE');
    /* Checked again after it finished: still no download. */
    expect((await call('get', `/manage/exports/${id}`, p.token)).body.data.url).toBeTruthy();
    const downloads = async () => ((await call('get', '/manage/audit?kind=exports&limit=100', p.token)).body.data as Row[]).filter((r) => r.action === 'applications.export_downloaded');
    expect(await downloads()).toEqual([]);

    const asked = await call('get', `/manage/exports/${id}?download=true`, p.token);
    expect(asked.body.data.url).toBeTruthy();
    const logged = await downloads();
    expect(logged).toHaveLength(1);
    expect(logged[0]!.resource_id).toBe(id);
  });
});
