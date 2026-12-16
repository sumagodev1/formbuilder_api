import { randomUUID } from 'node:crypto';
import { one, rows, withSystem, type Db } from '../db/pool';
import { logger } from '../lib/logger';
import type { PeopleField } from './fields';

/*
 * Who submitted an application: every submitted application is linked to one person of People. A person is found by
 * e-mail and mobile number:
 *  - a person who has the same e-mail or mobile, and nothing that contradicts it (another e-mail or another mobile), is
 *    the same person: the application is linked to them, and what they did not have yet (a mobile, an e-mail) is added;
 *  - otherwise a new person is made. When the e-mail or the mobile is someone else's but the other one differs, they may
 *    or may not be the same person: never merged automatically, the two are shown as possible duplicates until a Super
 *    Admin merges them or says they are different people.
 * The answers are never copied: a person is who they are (name, e-mail, mobile) and links to their applications.
 *
 * One identity lock for all of it (submissions, the batches that link existing applications, merges), so two
 * applications of a new person never make two people.
 */
const LOCK = 'people-identity';
const BATCH = 500;

export const lockIdentity = (db: Db) => db.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [LOCK]);

export function normalEmail(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const e = v.trim().toLowerCase();
  return e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : null;
}

/* Digits only; the country code of India (+91) and a leading 0 are dropped, so every way of writing it matches. */
export function normalMobile(v: unknown): string | null {
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  let d = String(v).replace(/\D/g, '');
  if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
  else if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  return d.length >= 6 && d.length <= 20 ? d : null;
}

const NAME_KEYS = /^(full_?name|name|applicant_?name|candidate_?name|student_?name|your_?name|name_of_(the_)?(applicant|candidate|student))$/;
const FIRST = /^(first_?name|fname|given_?name)$/;
const LAST = /^(last_?name|lname|surname|family_?name)$/;
const MOBILE_KEYS = /(^|_)(mobile|phone|contact_?(no|number)|whatsapp)(_|$)/;

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().replace(/\s+/g, ' ') : null);

function nameFromAnswers(answers: Record<string, unknown>): string | null {
  const keys = Object.keys(answers);
  const full = keys.find((k) => NAME_KEYS.test(k) && str(answers[k]));
  if (full) return str(answers[full]);
  const part = (re: RegExp) => str(answers[keys.find((k) => re.test(k)) ?? '']);
  const first = part(FIRST);
  if (!first) return null;
  return [first, part(LAST)].filter(Boolean).join(' ');
}

export interface Identity {
  name: string | null;
  email: string | null;
  mobile: string | null;
}

interface PendingRow {
  id: string;
  project_id: string;
  version_id: string;
  submitted_at: Date;
  answers: Record<string, unknown>;
  c_name: string | null;
  c_email: string | null;
  c_mobile: string | null;
}

interface CoreSources {
  name: string[];
  email: string[];
  mobile: string[];
}

async function coreSources(db: Db): Promise<CoreSources> {
  const s = await one<{ fields: PeopleField[] }>(`SELECT fields FROM people_settings`, [], db);
  const of = (id: string) => s?.fields.find((f) => f.id === id)?.sources ?? [];
  return { name: of('name'), email: of('email'), mobile: of('mobile') };
}

/* The e-mail and phone fields of each form version, in form order. */
async function typedKeys(db: Db, versionIds: string[]): Promise<Map<string, { email: string[]; phone: string[] }>> {
  const out = new Map<string, { email: string[]; phone: string[] }>();
  if (!versionIds.length) return out;
  const found = await rows<{ version_id: string; key: string; type: 'email' | 'phone' }>(
    `SELECT version_id, key, type FROM form_fields WHERE version_id = ANY($1::uuid[]) AND type IN ('email', 'phone') ORDER BY version_id, position`,
    [versionIds],
    db,
  );
  for (const f of found) {
    const e = out.get(f.version_id) ?? { email: [], phone: [] };
    e[f.type === 'email' ? 'email' : 'phone'].push(f.key);
    out.set(f.version_id, e);
  }
  return out;
}

/* The applicant's account first (verified when the form has sign-in), then the People settings, then the form's fields. */
function identityOf(app: PendingRow, typed: { email: string[]; phone: string[] } | undefined, core: CoreSources): Identity {
  const first = <T>(keys: string[], norm: (v: unknown) => T | null): T | null => {
    for (const k of keys) {
      const v = norm(app.answers[k]);
      if (v) return v;
    }
    return null;
  };
  const mobileKeys = Object.keys(app.answers).filter((k) => MOBILE_KEYS.test(k));
  return {
    email: normalEmail(app.c_email) ?? first(core.email, normalEmail) ?? first(typed?.email ?? [], normalEmail),
    mobile: normalMobile(app.c_mobile) ?? first(core.mobile, normalMobile) ?? first([...(typed?.phone ?? []), ...mobileKeys], normalMobile),
    name: (str(app.c_name) ?? first(core.name, str) ?? nameFromAnswers(app.answers))?.slice(0, 150) ?? null,
  };
}

const PENDING_SQL = `FROM applications a LEFT JOIN candidates c ON c.id = a.candidate_id
  WHERE a.status = 'SUBMITTED' AND NOT EXISTS (SELECT 1 FROM person_applications pa WHERE pa.application_id = a.id)`;

/* The identity of one submitted application (for separating it from a person). */
export async function identityOfApplication(db: Db, applicationId: string): Promise<Identity> {
  const app = await one<PendingRow>(
    `SELECT a.id, a.project_id, a.version_id, a.submitted_at, a.answers, c.name AS c_name, c.email AS c_email, c.mobile AS c_mobile
     FROM applications a LEFT JOIN candidates c ON c.id = a.candidate_id WHERE a.id = $1`,
    [applicationId],
    db,
  );
  if (!app) return { name: null, email: null, mobile: null };
  return identityOf(app, (await typedKeys(db, [app.version_id])).get(app.version_id), await coreSources(db));
}

interface Person {
  id: string;
  name: string | null;
  email: string | null;
  mobile: string | null;
  first: number | null;
  last: number | null;
  isNew: boolean;
  dirty: boolean;
}

/* Where a batch stopped: the next one starts after it, never reading the linked applications again. */
export interface Cursor {
  at: string;
  id: string;
}

/*
 * Links submitted applications that have no person yet (the given ones, or the oldest `limit` after `after`), in the
 * caller's transaction (bypass path). Returns how many were linked and where the batch stopped.
 */
export async function linkApplications(db: Db, opts: { ids?: string[]; limit?: number; after?: Cursor } = {}): Promise<{ linked: number; last: Cursor | null }> {
  await lockIdentity(db);
  const COLUMNS = `a.id, a.project_id, a.version_id, a.submitted_at, a.answers, c.name AS c_name, c.email AS c_email, c.mobile AS c_mobile`;
  const apps = opts.ids
    ? await rows<PendingRow>(`SELECT ${COLUMNS} ${PENDING_SQL} AND a.id = ANY($1::uuid[]) ORDER BY a.submitted_at, a.id`, [opts.ids], db)
    : await rows<PendingRow>(
        `SELECT ${COLUMNS} ${PENDING_SQL} AND ($1::timestamptz IS NULL OR (a.submitted_at, a.id) > ($1::timestamptz, $2::uuid))
         ORDER BY a.submitted_at, a.id LIMIT $3`,
        [opts.after?.at ?? null, opts.after?.id ?? null, opts.limit ?? BATCH],
        db,
      );
  if (!apps.length) return { linked: 0, last: null };
  const [typed, core] = await Promise.all([typedKeys(db, [...new Set(apps.map((a) => a.version_id))]), coreSources(db)]);
  const identities = apps.map((a) => identityOf(a, typed.get(a.version_id), core));

  const emails = [...new Set(identities.map((i) => i.email).filter((v): v is string => !!v))];
  const mobiles = [...new Set(identities.map((i) => i.mobile).filter((v): v is string => !!v))];
  const known = emails.length || mobiles.length
    ? await rows<{ id: string; name: string | null; email: string | null; mobile: string | null; first_applied_at: Date | null; last_applied_at: Date | null }>(
        `SELECT id, name, email, mobile, first_applied_at, last_applied_at FROM people
         WHERE email = ANY($1::text[]) OR mobile = ANY($2::text[]) ORDER BY created_at, id`,
        [emails, mobiles],
        db,
      )
    : [];
  const people: Person[] = known.map((p) => ({
    id: p.id,
    name: p.name,
    email: p.email,
    mobile: p.mobile,
    first: p.first_applied_at?.getTime() ?? null,
    last: p.last_applied_at?.getTime() ?? null,
    isNew: false,
    dirty: false,
  }));
  const byEmail = new Map<string, Person[]>();
  const byMobile = new Map<string, Person[]>();
  const index = (p: Person) => {
    if (p.email && !byEmail.get(p.email)?.includes(p)) byEmail.set(p.email, [...(byEmail.get(p.email) ?? []), p]);
    if (p.mobile && !byMobile.get(p.mobile)?.includes(p)) byMobile.set(p.mobile, [...(byMobile.get(p.mobile) ?? []), p]);
  };
  people.forEach(index);

  const links: { app: PendingRow; person: Person; matchedBy: string }[] = [];
  apps.forEach((app, i) => {
    const id = identities[i]!;
    const at = app.submitted_at.getTime();
    const candidates = [...new Set([...(id.email ? byEmail.get(id.email) ?? [] : []), ...(id.mobile ? byMobile.get(id.mobile) ?? [] : [])])];
    const consistent = candidates.filter((p) => (!id.email || !p.email || p.email === id.email) && (!id.mobile || !p.mobile || p.mobile === id.mobile));
    const score = (p: Person) => (id.email && p.email === id.email ? 2 : 0) + (id.mobile && p.mobile === id.mobile ? 1 : 0);
    let person = consistent.sort((a, b) => score(b) - score(a))[0];
    let matchedBy = 'NEW';
    if (person) {
      const s = score(person);
      matchedBy = s === 3 ? 'BOTH' : s === 2 ? 'EMAIL' : 'MOBILE';
      if (!person.email && id.email) person.email = id.email;
      if (!person.mobile && id.mobile) person.mobile = id.mobile;
      /* The newest application says what their name is now. */
      if (id.name && (person.last === null || at >= person.last)) person.name = id.name;
      person.first = person.first === null ? at : Math.min(person.first, at);
      person.last = person.last === null ? at : Math.max(person.last, at);
      person.dirty = true;
    } else {
      person = { id: randomUUID(), name: id.name, email: id.email, mobile: id.mobile, first: at, last: at, isNew: true, dirty: true };
      people.push(person);
    }
    index(person);
    links.push({ app, person, matchedBy });
  });

  const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString());
  const columns = (list: Person[]) => [list.map((p) => p.id), list.map((p) => p.name), list.map((p) => p.email), list.map((p) => p.mobile), list.map((p) => iso(p.first)), list.map((p) => iso(p.last))];
  const created = people.filter((p) => p.isNew);
  if (created.length)
    await db.query(
      `INSERT INTO people (id, name, email, mobile, first_applied_at, last_applied_at)
       SELECT id, name, email, mobile, first_at, last_at
       FROM unnest($1::uuid[], $2::text[], $3::text[], $4::text[], $5::timestamptz[], $6::timestamptz[]) WITH ORDINALITY AS t(id, name, email, mobile, first_at, last_at, n)
       ORDER BY n`,
      columns(created),
    );
  /* One by one, by primary key: a join with the list could be planned badly while the table's statistics are old. */
  for (const p of people.filter((x) => !x.isNew && x.dirty))
    await db.query(`UPDATE people SET name = $2, email = $3, mobile = $4, first_applied_at = $5, last_applied_at = $6 WHERE id = $1`, [p.id, p.name, p.email, p.mobile, iso(p.first), iso(p.last)]);
  await db.query(
    `INSERT INTO person_applications (application_id, project_id, person_id, matched_by)
     SELECT * FROM unnest($1::uuid[], $2::uuid[], $3::uuid[], $4::text[])`,
    [links.map((l) => l.app.id), links.map((l) => l.app.project_id), links.map((l) => l.person.id), links.map((l) => l.matchedBy)],
  );
  const tail = apps[apps.length - 1]!;
  return { linked: links.length, last: { at: tail.submitted_at.toISOString(), id: tail.id } };
}

export async function pendingCount(db: Db): Promise<number> {
  return (await one<{ n: number }>(`SELECT count(*)::int AS n ${PENDING_SQL}`, [], db))!.n;
}

/*
 * Links the applications submitted before People existed (or whose link failed), batch by batch, for at most `budgetMs`.
 * Returns how many are still waiting.
 */
export async function linkPending(budgetMs: number): Promise<number> {
  const until = Date.now() + budgetMs;
  let after: Cursor | undefined;
  let total = 0;
  try {
    for (;;) {
      const { linked, last } = await withSystem((db) => linkApplications(db, { after }));
      total += linked;
      if (linked < BATCH) return 0;
      after = last ?? undefined;
      if (Date.now() >= until) return await withSystem(pendingCount);
    }
  } finally {
    /* Thousands of new rows at once: the planner learns of them now, not at the next automatic analyze. */
    if (total >= 2000) await withSystem((db) => db.query(`ANALYZE people, person_applications`)).catch((err: unknown) => logger.warn({ err }, 'could not analyze People'));
  }
}

/* After a submission commits: the applicant is in People at once. A failure is logged; the next batch links it. */
export async function linkSubmitted(applicationId: string): Promise<void> {
  try {
    await withSystem((db) => linkApplications(db, { ids: [applicationId] }));
  } catch (err) {
    logger.error({ err, applicationId }, 'could not link the application to a person');
  }
}

/* When a person's applications changed (merge, separation): their first and last application. */
export async function refreshPerson(db: Db, personId: string): Promise<void> {
  await db.query(
    `UPDATE people p SET first_applied_at = s.first_at, last_applied_at = s.last_at
     FROM (SELECT min(a.submitted_at) AS first_at, max(a.submitted_at) AS last_at
           FROM person_applications pa JOIN applications a ON a.id = pa.application_id WHERE pa.person_id = $1) s
     WHERE p.id = $1`,
    [personId],
  );
}
