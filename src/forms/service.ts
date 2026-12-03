import { one, rows, type Db } from '../db/pool';
import { CHOICE_TYPES, choicesOf, locatedFields, type Answers, type FormSchema, type MasterData } from '../engine';
import { AppError } from '../http/errors';
import { dayIn } from '../lib/dates';
import { masterListIds } from './schema-check';

/* A form row as the services use it. */
export interface FormRow {
  id: string;
  project_id: string;
  name: string;
  slug: string;
  description: string | null;
  state: 'DRAFT' | 'PUBLISHED' | 'PAUSED' | 'CLOSED' | 'ARCHIVED';
  auth_mode: 'ANONYMOUS' | 'ACCOUNT' | 'OTP_EMAIL' | 'OTP_MOBILE';
  opens_at: Date | null;
  closes_at: Date | null;
  timezone: string;
  target_count: number | null;
  hard_cap: number | null;
  submitted_count: number;
  grace_minutes: number;
  allow_draft_view_after_close: boolean;
  allow_edit_after_submit: boolean;
  allow_multiple: boolean;
  application_prefix: string;
  messages: Record<string, string>;
  branding: Record<string, unknown>;
  published_version_id: string | null;
  created_at: Date;
  updated_at: Date;
}

export const FORM_COLUMNS = `id, project_id, name, slug, description, state, auth_mode, opens_at, closes_at, timezone, target_count,
  hard_cap, submitted_count, grace_minutes, allow_draft_view_after_close, allow_edit_after_submit, allow_multiple,
  application_prefix, messages, branding, published_version_id, created_at, updated_at`;

export async function formById(db: Db, id: string, lock = false): Promise<FormRow> {
  const f = await one<FormRow>(`SELECT ${FORM_COLUMNS} FROM forms WHERE id = $1 ${lock ? 'FOR UPDATE' : ''}`, [id], db);
  if (!f) throw AppError.notFound('Form not found');
  return f;
}

export interface VersionRow {
  id: string;
  form_id: string;
  version_no: number;
  status: 'DRAFT' | 'PUBLISHED' | 'SUPERSEDED';
  schema: FormSchema;
  revision: number;
  published_at: Date | null;
}

export async function versionById(db: Db, id: string): Promise<VersionRow> {
  const v = await one<VersionRow>(
    `SELECT id, form_id, version_no, status, schema, revision, published_at FROM form_versions WHERE id = $1`,
    [id],
    db,
  );
  if (!v) throw AppError.notFound('Form version not found');
  return v;
}

/* The items of the master lists a schema uses (inactive ones too: stored answers keep their labels). */
export async function mastersFor(db: Db, schema: FormSchema): Promise<MasterData> {
  const ids = masterListIds(schema);
  if (!ids.length) return {};
  const items = await rows<{ list_id: string; code: string; label: string; parent_code: string | null; active: boolean }>(
    `SELECT i.list_id, i.code, i.label, p.code AS parent_code, (i.is_active AND l.is_active) AS active
     FROM master_items i JOIN master_lists l ON l.id = i.list_id
     LEFT JOIN master_items p ON p.id = i.parent_item_id
     WHERE i.list_id = ANY($1::uuid[])
     ORDER BY i.sort_order, i.label`,
    [ids],
    db,
  );
  const out: MasterData = Object.fromEntries(ids.map((id) => [id, []]));
  for (const i of items) out[i.list_id]!.push({ code: i.code, label: i.label, parentCode: i.parent_code, active: i.active });
  return out;
}

/* The field index of a version (form_fields), written when a draft is saved and when it is published. */
export async function indexFields(db: Db, projectId: string, formId: string, versionId: string, versionNo: number, schema: FormSchema) {
  await db.query(`DELETE FROM form_fields WHERE version_id = $1`, [versionId]);
  const located = locatedFields(schema);
  if (!located.length) return;
  const values: unknown[] = [];
  const tuples = located.map(({ field, page }, i) => {
    const base = values.length;
    values.push(
      projectId,
      formId,
      versionId,
      versionNo,
      field.key,
      field.type,
      (field.label || field.key).slice(0, 300),
      page.id,
      i,
      field.active !== false,
      !!field.flags?.sensitive,
      field.flags?.listable !== false,
      field.options ? JSON.stringify(field.options) : null,
      field.optionsSource?.listId ?? field.location?.levels[0]?.listId ?? null,
      field.flags?.searchable !== false,
      field.flags?.exportable !== false,
    );
    return `(${Array.from({ length: 16 }, (_, j) => `$${base + j + 1}`).join(', ')})`;
  });
  await db.query(
    `INSERT INTO form_fields (project_id, form_id, version_id, version_no, key, type, label, page_id, position, is_active,
                              is_sensitive, is_listable, options, master_list_id, is_searchable, is_exportable)
     VALUES ${tuples.join(', ')}`,
    values,
  );
}

/*
 * The labels of the choice answers as they are now: kept with a submitted application (applications.answer_labels), so a
 * master item renamed later does not change what the application said.
 */
export function labelSnapshot(schema: FormSchema, answers: Answers, masters: MasterData): Record<string, string> {
  const out: Record<string, string> = {};
  const anyLabel = (listId: string | undefined, code: string) => (listId ? masters[listId]?.find((i) => i.code === code)?.label : undefined);
  for (const { field } of locatedFields(schema)) {
    const v = answers[field.key];
    if (v === undefined || v === null) continue;
    if (CHOICE_TYPES.includes(field.type)) {
      const choices = choicesOf(field, { today: '', masters, answers });
      const label = (c: string) => choices.find((x) => x.value === c)?.label ?? anyLabel(field.optionsSource?.listId, c) ?? c;
      out[field.key] = Array.isArray(v) ? (v as string[]).map(label).join(', ') : label(String(v));
    } else if (field.type === 'location' && Array.isArray(v)) {
      out[field.key] = (v as string[]).map((c, i) => anyLabel(field.location?.levels[i]?.listId, c) ?? c).join(' / ');
    }
  }
  return out;
}

/* ----------------------------------------------------------------------------------------------- availability */

export type Lifecycle = 'DRAFT' | 'SCHEDULED' | 'OPEN' | 'PAUSED' | 'CLOSED' | 'ARCHIVED';
export type PublicState = 'COMING_SOON' | 'OPEN' | 'PAUSED' | 'CLOSED';

export interface Availability {
  lifecycle: Lifecycle;
  /* What a candidate sees; null = the form is not public at all (draft, archived, project inactive). */
  state: PublicState | null;
  message: string | null;
  reason: 'NOT_PUBLISHED' | 'ARCHIVED' | 'PROJECT_INACTIVE' | 'BEFORE_START' | 'AFTER_END' | 'CAP_REACHED' | 'PAUSED' | 'CLOSED' | null;
}

const DEFAULT_MESSAGES = {
  comingSoon: 'This form is not open yet.',
  closed: 'Registration is closed.',
  paused: 'This form is temporarily unavailable. Please try again later.',
  capReached: 'The maximum number of applications has been reached. Registration is closed.',
};

/*
 * One rule for the form's availability, used at read, at every draft write and at the final submission. Manual states win
 * over the schedule: PAUSED and CLOSED close a form whatever its dates; ARCHIVED and DRAFT are not public. A target never
 * closes a form; a hard cap does.
 */
export function availabilityOf(
  form: Pick<FormRow, 'state' | 'opens_at' | 'closes_at' | 'hard_cap' | 'submitted_count' | 'messages' | 'published_version_id'>,
  project: { status: string; expired: boolean },
  now: Date = new Date(),
): Availability {
  const m = { ...DEFAULT_MESSAGES, ...(form.messages ?? {}) } as typeof DEFAULT_MESSAGES;
  if (project.status !== 'ACTIVE' || project.expired)
    return { lifecycle: form.state === 'ARCHIVED' ? 'ARCHIVED' : 'CLOSED', state: null, message: null, reason: 'PROJECT_INACTIVE' };
  if (form.state === 'ARCHIVED') return { lifecycle: 'ARCHIVED', state: null, message: null, reason: 'ARCHIVED' };
  if (form.state === 'DRAFT' || !form.published_version_id) return { lifecycle: 'DRAFT', state: null, message: null, reason: 'NOT_PUBLISHED' };
  if (form.state === 'PAUSED') return { lifecycle: 'PAUSED', state: 'PAUSED', message: m.paused, reason: 'PAUSED' };
  if (form.state === 'CLOSED') return { lifecycle: 'CLOSED', state: 'CLOSED', message: m.closed, reason: 'CLOSED' };
  if (form.opens_at && now < form.opens_at) return { lifecycle: 'SCHEDULED', state: 'COMING_SOON', message: m.comingSoon, reason: 'BEFORE_START' };
  if (form.closes_at && now >= form.closes_at) return { lifecycle: 'CLOSED', state: 'CLOSED', message: m.closed, reason: 'AFTER_END' };
  if (form.hard_cap && form.submitted_count >= form.hard_cap) return { lifecycle: 'CLOSED', state: 'CLOSED', message: m.capReached, reason: 'CAP_REACHED' };
  return { lifecycle: 'OPEN', state: 'OPEN', message: null, reason: null };
}

/* Today in the form's time zone (for date rules such as age and "not in the future"). */
export const todayFor = (form: Pick<FormRow, 'timezone'>) => dayIn(form.timezone);
