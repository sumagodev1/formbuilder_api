import { rows, type Db } from '../db/pool';
import type { AnswerValue, OptionDef } from '../engine';
import type { Access } from '../rbac/access';
import { maskValue } from '../rbac/access';
import type { FieldLevel } from '../rbac/permissions';

/*
 * The fields of a form across all its versions (an application keeps the version it was started on, so a column of the
 * listing may be a field the latest version no longer has). Labels are the latest ones; option labels come from the version
 * of each application, so historical labels stay readable. Each field carries the caller's access level.
 */
export interface CatalogField {
  key: string;
  type: string;
  label: string;
  sensitive: boolean;
  listable: boolean;
  searchable: boolean;
  /* In the latest version (else: historical only). */
  current: boolean;
  masterListId: string | null;
  level: FieldLevel;
  /* The level it is exported with ('none' = never exported for this member). */
  exportLevel: FieldLevel;
}

export const SYSTEM_COLUMNS = [
  { key: '@number', label: 'Application no.', type: 'text' },
  { key: '@stage', label: 'Status', type: 'status' },
  { key: '@review', label: 'Review status', type: 'text' },
  { key: '@progress', label: 'Progress', type: 'number' },
  { key: '@candidate', label: 'Candidate', type: 'text' },
  { key: '@submitted', label: 'Submitted', type: 'datetime' },
  { key: '@created', label: 'Started', type: 'datetime' },
  { key: '@updated', label: 'Last activity', type: 'datetime' },
  { key: '@version', label: 'Version', type: 'number' },
] as const;
export const SYSTEM_KEYS = new Set<string>(SYSTEM_COLUMNS.map((c) => c.key));

/*
 * The fields applicants were asked: those of the published versions, as the latest of them has them. What only the draft
 * has (a new field, a new label) shows once it is published; a form never published offers its draft's fields, so that its
 * listing can be prepared. The flags count in every version, the draft too: a field marked sensitive is masked at once.
 */
export async function catalogOf(db: Db, formId: string, access: Access): Promise<CatalogField[]> {
  const list = await rows<{ key: string; type: string; label: string; sensitive: boolean; listable: boolean; searchable: boolean; exportable: boolean; latest: number; draft_only: boolean; published_version: number | null; position: number; master_list_id: string | null }>(
    `SELECT DISTINCT ON (ff.key) ff.key, ff.type, ff.label, ff.master_list_id,
            bool_or(ff.is_sensitive) OVER (PARTITION BY ff.key) AS sensitive,
            bool_and(ff.is_listable) OVER (PARTITION BY ff.key) AS listable,
            bool_and(ff.is_searchable) OVER (PARTITION BY ff.key) AS searchable,
            bool_and(ff.is_exportable) OVER (PARTITION BY ff.key) AS exportable,
            coalesce(min(ff.position) FILTER (WHERE v.status <> 'DRAFT') OVER (PARTITION BY ff.key), min(ff.position) OVER (PARTITION BY ff.key)) AS position,
            ff.version_no AS latest,
            v.status = 'DRAFT' AS draft_only,
            (SELECT max(p.version_no) FROM form_versions p WHERE p.form_id = $1 AND p.status <> 'DRAFT') AS published_version
     FROM form_fields ff JOIN form_versions v ON v.id = ff.version_id
     WHERE ff.form_id = $1 AND ff.type NOT IN ('heading', 'paragraph', 'divider')
     ORDER BY ff.key, v.status = 'DRAFT', ff.version_no DESC, ff.position`,
    [formId],
    db,
  );
  return list
    .filter((f) => f.published_version === null || !f.draft_only)
    .sort((a, b) => a.position - b.position)
    .map((f) => ({
      key: f.key,
      type: f.type,
      label: f.label,
      sensitive: f.sensitive,
      listable: f.listable,
      searchable: f.searchable,
      current: f.published_version === null || f.latest === f.published_version,
      masterListId: f.master_list_id,
      level: access.fieldLevel(formId, f.key, f.sensitive),
      exportLevel: f.exportable ? access.exportLevel(formId, f.key, f.sensitive) : ('none' as FieldLevel),
    }));
}

/* Option labels per version and master item labels, for showing stored codes as people read them. */
export interface Labels {
  /* versionId → key → value → label (static options of that version). */
  options: Map<string, Map<string, Map<string, string>>>;
  /* versionId → key → the master lists of the field (one, or one per location level). */
  lists: Map<string, Map<string, string[]>>;
  /* listId → code → label */
  masters: Map<string, Map<string, string>>;
}

interface SchemaLike {
  pages: { sections: { fields: { key: string; options?: OptionDef[]; optionsSource?: { listId: string }; location?: { levels: { listId: string }[] } }[] }[] }[];
}

export async function labelsFor(db: Db, formId: string): Promise<Labels> {
  const versions = await rows<{ id: string; schema: SchemaLike }>(`SELECT id, schema FROM form_versions WHERE form_id = $1`, [formId], db);
  const options = new Map<string, Map<string, Map<string, string>>>();
  const lists = new Map<string, Map<string, string[]>>();
  const listIds = new Set<string>();
  for (const v of versions) {
    const o = new Map<string, Map<string, string>>();
    const l = new Map<string, string[]>();
    for (const p of v.schema.pages)
      for (const s of p.sections)
        for (const f of s.fields) {
          if (f.options?.length) o.set(f.key, new Map(f.options.map((x) => [x.value, x.label])));
          const ids = f.optionsSource ? [f.optionsSource.listId] : (f.location?.levels.map((x) => x.listId) ?? []);
          if (ids.length) {
            l.set(f.key, ids);
            ids.forEach((id) => listIds.add(id));
          }
        }
    options.set(v.id, o);
    lists.set(v.id, l);
  }
  const masters = new Map<string, Map<string, string>>();
  if (listIds.size) {
    const items = await rows<{ list_id: string; code: string; label: string }>(`SELECT list_id, code, label FROM master_items WHERE list_id = ANY($1::uuid[])`, [[...listIds]], db);
    for (const i of items) {
      if (!masters.has(i.list_id)) masters.set(i.list_id, new Map());
      masters.get(i.list_id)!.set(i.code, i.label);
    }
  }
  return { options, lists, masters };
}

export function labelOf(labels: Labels, versionId: string, key: string, code: string, level = 0): string {
  const own = labels.options.get(versionId)?.get(key)?.get(code);
  if (own) return own;
  const listId = labels.lists.get(versionId)?.get(key)?.[level];
  return (listId && labels.masters.get(listId)?.get(code)) || code;
}

/* An answer as text for lists and exports. */
export function displayValue(
  f: Pick<CatalogField, 'type' | 'key'>,
  v: AnswerValue | undefined,
  labels: Labels,
  versionId: string,
  /* The labels as they were at submission (applications.answer_labels): they win over today's labels. */
  snapshot?: Record<string, string> | null,
): string {
  if (v === undefined || v === null || v === '') return '';
  if (snapshot && typeof snapshot[f.key] === 'string') return snapshot[f.key]!;
  switch (f.type) {
    case 'checkbox':
      return v === true ? 'Yes' : 'No';
    case 'select':
    case 'radio':
      return labelOf(labels, versionId, f.key, String(v));
    case 'checkboxes':
    case 'multiselect':
      return Array.isArray(v) ? (v as string[]).map((c) => labelOf(labels, versionId, f.key, c)).join(', ') : String(v);
    case 'location':
      return Array.isArray(v) ? (v as string[]).map((c, i) => labelOf(labels, versionId, f.key, c, i)).join(' / ') : String(v);
    case 'file':
    case 'image':
    case 'signature':
      return Array.isArray(v) ? `${v.length} file${v.length === 1 ? '' : 's'}` : '';
    case 'repeater':
      return Array.isArray(v) ? `${v.length} entr${v.length === 1 ? 'y' : 'ies'}` : '';
    default:
      return Array.isArray(v) ? v.join(', ') : String(v);
  }
}

/* The value a member may see: nothing (none), a mask (masked), or the answer. */
export function visibleValue(level: FieldLevel, text: string): string | null {
  if (level === 'none') return null;
  if (level === 'masked') return maskValue(text);
  return text;
}
