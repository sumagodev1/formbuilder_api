import { z } from 'zod';
import { one, rows, type Db } from '../db/pool';
import { conditionRefs, locatedFields, type Condition, type FieldDef, type FormSchema } from '../engine';
import { Api } from '../http/api';
import { AppError, describeDependencies, type Dependency } from '../http/errors';
import { created, ok } from '../http/respond';
import { contains, listQuery, offset, pageMeta } from '../lib/paging';
import { idParams, text, uuid } from '../lib/text';
import { audit, staffActor } from '../services/audit';
import { optionalRichText } from '../lib/rich-html';

/*
 * Master data of a project: lists (technologies, qualifications, colleges, locations, documents, categories …) and their
 * items, with optional parent/child lists (State → District). A form field takes its choices from a list; answers store the
 * item's code, which never changes. Only active items are offered and accepted for new answers; inactive ones keep their
 * label for answers already given. Deleting is refused while anything refers to a list or an item.
 */
export const mastersApi = new Api('Master data');
const api = mastersApi;

const codeSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/, 'Code: letters, digits, _ . - (max 80), starting with a letter or digit');

interface FieldUse {
  formId: string;
  key: string;
  multi: boolean;
  level: number | null;
}

/* Every field of every version of the project that takes its choices from the list. */
async function fieldsUsing(db: Db, listId: string): Promise<{ uses: FieldUse[]; conditions: { schema: FormSchema; keys: Set<string> }[] }> {
  const versions = await rows<{ form_id: string; schema: FormSchema }>(
    `SELECT form_id, schema FROM form_versions WHERE schema::text LIKE $1`,
    [`%${listId}%`],
    db,
  );
  const uses: FieldUse[] = [];
  const conditions: { schema: FormSchema; keys: Set<string> }[] = [];
  for (const v of versions) {
    const keys = new Set<string>();
    const visit = (f: FieldDef) => {
      if (f.optionsSource?.listId === listId) {
        uses.push({ formId: v.form_id, key: f.key, multi: ['checkboxes', 'multiselect'].includes(f.type), level: null });
        keys.add(f.key);
      }
      f.location?.levels.forEach((l, i) => {
        if (l.listId === listId) {
          uses.push({ formId: v.form_id, key: f.key, multi: true, level: i });
          keys.add(f.key);
        }
      });
    };
    for (const { field } of locatedFields(v.schema)) {
      visit(field);
      field.repeater?.fields.forEach(visit);
    }
    conditions.push({ schema: v.schema, keys });
  }
  return { uses, conditions };
}

/* Conditions anywhere in a schema that compare one of `keys` with `code`. */
function ruleReferences(schema: FormSchema, keys: Set<string>, code: string): number {
  let n = 0;
  const scan = (c: Condition | undefined) => {
    if (!c) return;
    if ('all' in c) c.all.forEach(scan);
    else if ('any' in c) c.any.forEach(scan);
    else if ('not' in c) scan(c.not);
    else if (keys.has(c.field) && (Array.isArray(c.value) ? c.value.includes(code) : c.value === code)) n++;
  };
  for (const p of schema.pages) {
    scan(p.visibleWhen);
    for (const s of p.sections) {
      scan(s.visibleWhen);
      for (const f of s.fields) {
        scan(f.visibleWhen);
        scan(f.requiredWhen);
      }
    }
  }
  for (const e of schema.eligibility ?? []) scan(e.when);
  void conditionRefs;
  return n;
}

async function itemDependencies(db: Db, listId: string, itemId: string, code: string): Promise<Dependency[]> {
  const children = (await one<{ n: number }>(`SELECT count(*) AS n FROM master_items WHERE parent_item_id = $1`, [itemId], db))!.n;
  const { uses, conditions } = await fieldsUsing(db, listId);
  let answers = 0;
  const seen = new Set<string>();
  for (const u of uses) {
    const k = `${u.formId}:${u.key}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const r = await one<{ n: number }>(
      `SELECT count(*) AS n FROM applications WHERE form_id = $1 AND (answers -> $2 = to_jsonb($3::text) OR (jsonb_typeof(answers -> $2) = 'array' AND answers -> $2 ? $3))`,
      [u.formId, u.key, code],
      db,
    );
    answers += r!.n;
  }
  const rules = conditions.reduce((s, c) => s + ruleReferences(c.schema, c.keys, code), 0);
  return [
    { type: 'applications', count: answers },
    { type: 'child items', count: children },
    { type: 'conditional rules', count: rules },
  ].filter((d) => d.count > 0);
}

api.get('/manage/masters', { auth: 'staff', permission: 'masters.view', summary: 'Master lists' }, async ({ db }) =>
  ok(
    await rows(
      `SELECT l.id, l.name, l.description, l.parent_list_id, p.name AS parent_list_name, l.is_active, l.created_at, l.updated_at,
              (SELECT count(*) FROM master_items i WHERE i.list_id = l.id) AS items,
              (SELECT count(*) FROM master_items i WHERE i.list_id = l.id AND i.is_active) AS active_items
       FROM master_lists l LEFT JOIN master_lists p ON p.id = l.parent_list_id ORDER BY lower(l.name)`,
      [],
      db,
    ),
  ),
);

const listBody = z.object({ name: text('Name', 120), description: optionalRichText('Description', 500), parentListId: uuid('Parent list').nullable().optional() }).strict();

api.post('/manage/masters', { auth: 'staff', permission: 'masters.create', summary: 'Create a master list', status: 201, body: listBody }, async ({ db, staff, body, req }) => {
  if (body.parentListId && !(await one(`SELECT 1 FROM master_lists WHERE id = $1`, [body.parentListId], db)))
    throw AppError.validation([{ field: 'body.parentListId', message: 'Unknown parent list' }]);
  const r = await one<{ id: string }>(
    `INSERT INTO master_lists (project_id, name, description, parent_list_id) VALUES ($1, $2, $3, $4) RETURNING id`,
    [staff.project.id, body.name, body.description ?? null, body.parentListId ?? null],
    db,
  );
  await audit(db, req, { projectId: staff.project.id, action: 'master.list_created', resource: 'master_list', resourceId: r!.id, actor: staffActor(staff), details: { name: body.name } });
  return created({ id: r!.id }, 'List created');
});

api.patch(
  '/manage/masters/:id',
  {
    auth: 'staff',
    permission: 'masters.edit',
    summary: 'Rename, describe, activate or deactivate a list',
    params: idParams,
    body: z.object({ name: text('Name', 120).optional(), description: optionalRichText('Description', 500), isActive: z.boolean().optional() }).strict(),
  },
  async ({ db, staff, params, body, req }) => {
    const r = await db.query(
      `UPDATE master_lists SET name = coalesce($2, name), description = CASE WHEN $3::boolean THEN $4 ELSE description END,
         is_active = coalesce($5, is_active) WHERE id = $1`,
      [params.id, body.name ?? null, body.description !== undefined, body.description ?? null, body.isActive ?? null],
    );
    if (!r.rowCount) throw AppError.notFound('List not found');
    await audit(db, req, { projectId: staff.project.id, action: 'master.list_updated', resource: 'master_list', resourceId: params.id, actor: staffActor(staff), details: { changed: Object.keys(body) } });
    return ok(null, 'List saved');
  },
);

api.delete('/manage/masters/:id', { auth: 'staff', permission: 'masters.delete', summary: 'Delete a list nothing refers to', params: idParams }, async ({ db, staff, params, req }) => {
  const l = await one<{ id: string; name: string }>(`SELECT id, name FROM master_lists WHERE id = $1 FOR UPDATE`, [params.id], db);
  if (!l) throw AppError.notFound('List not found');
  const items = (await one<{ n: number }>(`SELECT count(*) AS n FROM master_items WHERE list_id = $1`, [l.id], db))!.n;
  const childLists = (await one<{ n: number }>(`SELECT count(*) AS n FROM master_lists WHERE parent_list_id = $1`, [l.id], db))!.n;
  const { uses } = await fieldsUsing(db, l.id);
  const deps = [
    { type: 'items', count: items },
    { type: 'child lists', count: childLists },
    { type: 'form fields', count: new Set(uses.map((u) => `${u.formId}:${u.key}`)).size },
  ].filter((d) => d.count > 0);
  if (deps.length) throw AppError.dependencies(`${l.name} cannot be deleted because it has ${describeDependencies(deps)}. Deactivate it instead.`, deps);
  await db.query(`DELETE FROM master_lists WHERE id = $1`, [l.id]);
  await audit(db, req, { projectId: staff.project.id, action: 'master.list_deleted', resource: 'master_list', resourceId: l.id, actor: staffActor(staff), details: { name: l.name } });
  return ok(null, 'List deleted');
});

/* ------------------------------------------------------------------------------------------------------------ items */

const listParams = z.object({ id: uuid() });
const itemParams = z.object({ id: uuid(), itemId: uuid() });
const itemsQuery = listQuery(['sort_order', 'label', 'code', 'created_at'] as const, 'ASC').extend({
  parentId: uuid().optional(),
  active: z.enum(['true', 'false']).optional(),
});

api.get('/manage/masters/:id/items', { auth: 'staff', permission: 'masters.view', summary: 'Items of a list', params: listParams, query: itemsQuery }, async ({ db, params, query }) => {
  const where = ['i.list_id = $1'];
  const values: unknown[] = [params.id];
  if (query.search) {
    values.push(contains(query.search));
    where.push(`(i.label ILIKE $${values.length} OR i.code ILIKE $${values.length})`);
  }
  if (query.parentId) {
    values.push(query.parentId);
    where.push(`i.parent_item_id = $${values.length}`);
  }
  if (query.active) where.push(query.active === 'true' ? 'i.is_active' : 'NOT i.is_active');
  const w = where.join(' AND ');
  const total = (await one<{ n: number }>(`SELECT count(*) AS n FROM master_items i WHERE ${w}`, values, db))!.n;
  const list = await rows(
    `SELECT i.id, i.code, i.label, i.sort_order, i.is_active, i.parent_item_id, p.label AS parent_label, p.code AS parent_code, i.updated_at
     FROM master_items i LEFT JOIN master_items p ON p.id = i.parent_item_id
     WHERE ${w} ORDER BY i.${query.sortBy} ${query.sortOrder}, i.label, i.id LIMIT ${query.limit} OFFSET ${offset(query)}`,
    values,
    db,
  );
  return ok(list, 'Items', pageMeta(query, total));
});

async function parentFor(db: Db, listId: string, parentItemId: string | null | undefined) {
  if (!parentItemId) return null;
  const ok2 = await one(
    `SELECT 1 FROM master_items p JOIN master_lists l ON l.id = $1 WHERE p.id = $2 AND p.list_id = l.parent_list_id`,
    [listId, parentItemId],
    db,
  );
  if (!ok2) throw AppError.validation([{ field: 'body.parentItemId', message: 'The parent must be an item of the parent list' }]);
  return parentItemId;
}

/* Where new items go: after the last one of a list that has been put in order, else 0 (ordered by label, as before). */
async function nextSortOrder(db: Db, listId: string): Promise<number> {
  const r = await one<{ n: number | null }>(`SELECT max(sort_order) AS n FROM master_items WHERE list_id = $1`, [listId], db);
  return r?.n ? Math.min(r.n + 1, 100000) : 0;
}

const itemBody = z
  .object({
    code: codeSchema,
    label: text('Label', 200),
    parentItemId: uuid('Parent').nullable().optional(),
    /* Left out: at the end of a list that has been put in order, else 0 (by label, as before). */
    sortOrder: z.number().int().min(0).max(100000).optional(),
    isActive: z.boolean().default(true),
  })
  .strict();

api.post('/manage/masters/:id/items', { auth: 'staff', permission: 'masters.create', summary: 'Add an item', status: 201, params: listParams, body: itemBody }, async ({ db, staff, params, body, req }) => {
  if (!(await one(`SELECT 1 FROM master_lists WHERE id = $1`, [params.id], db))) throw AppError.notFound('List not found');
  const parent = await parentFor(db, params.id, body.parentItemId);
  if (await one(`SELECT 1 FROM master_items WHERE list_id = $1 AND lower(code) = lower($2)`, [params.id, body.code], db))
    throw AppError.conflict('An item with this code exists in the list.');
  const r = await one<{ id: string }>(
    `INSERT INTO master_items (project_id, list_id, parent_item_id, code, label, sort_order, is_active) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [staff.project.id, params.id, parent, body.code, body.label, body.sortOrder ?? (await nextSortOrder(db, params.id)), body.isActive],
    db,
  );
  await audit(db, req, { projectId: staff.project.id, action: 'master.item_created', resource: 'master_item', resourceId: r!.id, actor: staffActor(staff), details: { listId: params.id, code: body.code } });
  return created({ id: r!.id }, 'Item added');
});

api.post(
  '/manage/masters/:id/items/bulk',
  {
    auth: 'staff',
    permission: 'masters.create',
    summary: 'Add many items at once (codes that exist are skipped)',
    params: listParams,
    body: z.object({ items: z.array(z.object({ code: codeSchema, label: text('Label', 200), parentCode: codeSchema.optional() }).strict()).min(1).max(2000) }).strict(),
  },
  async ({ db, staff, params, body, req }) => {
    const list = await one<{ parent_list_id: string | null }>(`SELECT parent_list_id FROM master_lists WHERE id = $1`, [params.id], db);
    if (!list) throw AppError.notFound('List not found');
    const parents = list.parent_list_id
      ? new Map((await rows<{ id: string; code: string }>(`SELECT id, lower(code) AS code FROM master_items WHERE list_id = $1`, [list.parent_list_id], db)).map((p) => [p.code, p.id]))
      : new Map<string, string>();
    const errors: { field: string; message: string }[] = [];
    body.items.forEach((it, i) => {
      if (it.parentCode && !parents.has(it.parentCode.toLowerCase())) errors.push({ field: `body.items.${i}.parentCode`, message: `Unknown parent ${it.parentCode}` });
      if (it.parentCode && !list.parent_list_id) errors.push({ field: `body.items.${i}.parentCode`, message: 'This list has no parent list' });
    });
    if (errors.length) throw AppError.validation(errors.slice(0, 50));
    let added = 0;
    const base = await nextSortOrder(db, params.id);
    for (const [i, it] of body.items.entries()) {
      const r = await db.query(
        `INSERT INTO master_items (project_id, list_id, parent_item_id, code, label, sort_order) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (list_id, lower(code)) DO NOTHING`,
        [staff.project.id, params.id, it.parentCode ? parents.get(it.parentCode.toLowerCase()) : null, it.code, it.label, base + i],
      );
      added += r.rowCount ?? 0;
    }
    await audit(db, req, { projectId: staff.project.id, action: 'master.items_imported', resource: 'master_list', resourceId: params.id, actor: staffActor(staff), details: { added, given: body.items.length } });
    return ok({ added, skipped: body.items.length - added }, `${added} item${added === 1 ? '' : 's'} added`);
  },
);

api.patch(
  '/manage/masters/:id/items/:itemId',
  {
    auth: 'staff',
    permission: 'masters.edit',
    summary: 'Change an item (its code never changes)',
    params: itemParams,
    body: z.object({ label: text('Label', 200).optional(), sortOrder: z.number().int().min(0).max(100000).optional(), isActive: z.boolean().optional(), parentItemId: uuid().nullable().optional() }).strict(),
  },
  async ({ db, staff, params, body, req }) => {
    const parent = body.parentItemId === undefined ? undefined : await parentFor(db, params.id, body.parentItemId);
    const r = await db.query(
      `UPDATE master_items SET label = coalesce($3, label), sort_order = coalesce($4, sort_order), is_active = coalesce($5, is_active),
         parent_item_id = CASE WHEN $6::boolean THEN $7::uuid ELSE parent_item_id END
       WHERE id = $2 AND list_id = $1`,
      [params.id, params.itemId, body.label ?? null, body.sortOrder ?? null, body.isActive ?? null, parent !== undefined, parent ?? null],
    );
    if (!r.rowCount) throw AppError.notFound('Item not found');
    await audit(db, req, { projectId: staff.project.id, action: 'master.item_updated', resource: 'master_item', resourceId: params.itemId, actor: staffActor(staff), details: { changed: Object.keys(body), isActive: body.isActive } });
    return ok(null, 'Item saved');
  },
);

/* Drag and drop: put an item just before or after another; the list is then numbered 1, 2, 3… in its new order. */
api.post(
  '/manage/masters/:id/items/:itemId/move',
  {
    auth: 'staff',
    permission: 'masters.edit',
    summary: 'Move an item before or after another (drag and drop)',
    params: itemParams,
    body: z.object({ targetId: uuid('Target'), place: z.enum(['before', 'after']) }).strict(),
  },
  async ({ db, staff, params, body, req }) => {
    const ids = (await rows<{ id: string }>(`SELECT id FROM master_items WHERE list_id = $1 ORDER BY sort_order, label, id`, [params.id], db)).map((r) => r.id);
    if (!ids.includes(params.itemId) || !ids.includes(body.targetId)) throw AppError.notFound('Item not found');
    if (body.targetId !== params.itemId) {
      ids.splice(ids.indexOf(params.itemId), 1);
      ids.splice(ids.indexOf(body.targetId) + (body.place === 'after' ? 1 : 0), 0, params.itemId);
      await db.query(
        `UPDATE master_items m SET sort_order = o.n::int FROM unnest($2::uuid[]) WITH ORDINALITY AS o(id, n) WHERE m.id = o.id AND m.list_id = $1 AND m.sort_order <> o.n`,
        [params.id, ids],
      );
      await audit(db, req, { projectId: staff.project.id, action: 'master.item_moved', resource: 'master_item', resourceId: params.itemId, actor: staffActor(staff), details: { listId: params.id, targetId: body.targetId, place: body.place } });
    }
    return ok(null, 'Order saved');
  },
);

api.get('/manage/masters/:id/items/:itemId/usage', { auth: 'staff', permission: 'masters.view', summary: 'What refers to an item', params: itemParams }, async ({ db, params }) => {
  const item = await one<{ code: string }>(`SELECT code FROM master_items WHERE id = $1 AND list_id = $2`, [params.itemId, params.id], db);
  if (!item) throw AppError.notFound('Item not found');
  return ok(await itemDependencies(db, params.id, params.itemId, item.code));
});

api.delete('/manage/masters/:id/items/:itemId', { auth: 'staff', permission: 'masters.delete', summary: 'Delete an item nothing refers to', params: itemParams }, async ({ db, staff, params, req }) => {
  const item = await one<{ id: string; code: string; label: string }>(`SELECT id, code, label FROM master_items WHERE id = $1 AND list_id = $2 FOR UPDATE`, [params.itemId, params.id], db);
  if (!item) throw AppError.notFound('Item not found');
  const deps = await itemDependencies(db, params.id, item.id, item.code);
  if (deps.length)
    throw AppError.dependencies(`${item.label} cannot be deleted because ${describeDependencies(deps)} reference it. Deactivate it instead.`, deps);
  await db.query(`DELETE FROM master_items WHERE id = $1`, [item.id]);
  await audit(db, req, { projectId: staff.project.id, action: 'master.item_deleted', resource: 'master_item', resourceId: item.id, actor: staffActor(staff), details: { listId: params.id, code: item.code } });
  return ok(null, 'Item deleted');
});
