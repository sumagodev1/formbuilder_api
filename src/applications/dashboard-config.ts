import { z } from 'zod';
import { one, type Db } from '../db/pool';
import type { CatalogField } from './catalog';
import { SYSTEM_COLUMNS, SYSTEM_KEYS } from './catalog';
import { FILTER_TYPE_LABELS, FILTER_TYPES, filterTypesFor } from '../engine/filters';

/*
 * The listing / dashboard configuration of a form: columns (order, visibility), default sort, page size, layout, search
 * fields, filters, summary cards and charts. The project default is set by members with dashboard_settings.manage; any
 * member may keep personal preferences. Whatever a configuration names, a member only ever sees the fields their roles
 * allow (columns they cannot view are left out, masked ones stay masked).
 */
const key = z.string().max(61);
export const dashboardConfigSchema = z
  .object({
    columns: z.array(z.object({ key, visible: z.boolean().default(true), label: z.string().max(100).optional() }).strict()).max(60),
    sort: z.object({ key, dir: z.enum(['ASC', 'DESC']) }).strict(),
    pageSize: z.number().int().min(5).max(200),
    layout: z.enum(['table', 'cards']),
    searchFields: z.array(key).max(30),
    filters: z.array(z.object({ key, type: z.enum(FILTER_TYPES) }).strict()).max(20),
    cards: z.array(z.enum(['registered', 'not_started', 'in_progress', 'submitted', 'applications', 'target', 'remaining', 'achievement'])).max(8),
    charts: z.array(z.object({ key, type: z.enum(['bar', 'pie']), title: z.string().max(100).optional() }).strict()).max(8),
  })
  .strict();
export type DashboardConfig = z.infer<typeof dashboardConfigSchema>;

const CHOICE = ['select', 'radio', 'checkboxes', 'multiselect', 'checkbox', 'rating'];

export function defaultConfig(catalog: CatalogField[]): DashboardConfig {
  const fields = catalog.filter((f) => f.current && f.listable && !['file', 'image', 'signature', 'repeater'].includes(f.type));
  return {
    columns: [
      { key: '@number', visible: true },
      ...fields.slice(0, 5).map((f) => ({ key: f.key, visible: true })),
      { key: '@stage', visible: true },
      { key: '@progress', visible: true },
      { key: '@updated', visible: true },
    ],
    sort: { key: '@updated', dir: 'DESC' },
    pageSize: 25,
    layout: 'table',
    searchFields: fields.filter((f) => ['text', 'email', 'phone'].includes(f.type)).map((f) => f.key).slice(0, 6),
    filters: [{ key: '@stage', type: 'status' }, ...fields.filter((f) => CHOICE.includes(f.type)).slice(0, 4).map((f) => ({ key: f.key, type: 'option' as const }))],
    cards: ['registered', 'not_started', 'in_progress', 'submitted', 'target', 'remaining', 'achievement'],
    charts: fields.filter((f) => ['select', 'radio'].includes(f.type)).slice(0, 2).map((f) => ({ key: f.key, type: 'bar' as const })),
  };
}

/*
 * A saved configuration as it can be used now: without the fields the form does not have (no longer, or not published yet),
 * so that the listing opens and the configuration can be saved again. What is stored is not changed.
 */
export function usableConfig(saved: DashboardConfig | undefined, catalog: CatalogField[]): DashboardConfig {
  const parsed = dashboardConfigSchema.safeParse(saved);
  if (!parsed.success) return defaultConfig(catalog);
  const config = parsed.data;
  const known = (k: string) => SYSTEM_KEYS.has(k) || catalog.some((f) => f.key === k);
  return {
    ...config,
    columns: config.columns.filter((c) => known(c.key)),
    sort: known(config.sort.key) ? config.sort : defaultConfig(catalog).sort,
    searchFields: config.searchFields.filter(known),
    filters: config.filters.filter((f, i) => known(f.key) && suits(f, catalog) && config.filters.findIndex((x) => x.key === f.key) === i),
    charts: config.charts.filter((c) => known(c.key)),
  };
}

/* The configuration in force for a member: their own, else the project's, else the default. */
export async function configFor(db: Db, formId: string, userId: string, catalog: CatalogField[]): Promise<{ config: DashboardConfig; source: 'user' | 'project' | 'default' }> {
  const own = await one<{ config: DashboardConfig }>(`SELECT config FROM dashboard_configurations WHERE form_id = $1 AND user_id = $2`, [formId, userId], db);
  const project = own ? null : await one<{ config: DashboardConfig }>(`SELECT config FROM dashboard_configurations WHERE form_id = $1 AND user_id IS NULL`, [formId], db);
  return { config: usableConfig(own?.config ?? project?.config, catalog), source: own ? 'user' : project ? 'project' : 'default' };
}

/* The type of a filter is one its field offers (a dropdown, a text box...). */
const typeOf = (key: string, catalog: CatalogField[]) => SYSTEM_COLUMNS.find((c) => c.key === key)?.type ?? catalog.find((f) => f.key === key)?.type ?? '';
const suits = (f: DashboardConfig['filters'][number], catalog: CatalogField[]) => filterTypesFor(f.key, typeOf(f.key, catalog)).includes(f.type);

/* Filters of a configuration that cannot work: a type its field does not offer, or the same field twice. */
export function filterProblems(config: DashboardConfig, catalog: CatalogField[]): string[] {
  const problems: string[] = [];
  const label = (k: string) => SYSTEM_COLUMNS.find((c) => c.key === k)?.label ?? catalog.find((f) => f.key === k)?.label ?? k;
  config.filters.forEach((f, i) => {
    if (config.filters.findIndex((x) => x.key === f.key) !== i) problems.push(`${label(f.key)} has more than one filter`);
    else if (!suits(f, catalog)) problems.push(filterTypesFor(f.key, typeOf(f.key, catalog)).length ? `${label(f.key)} cannot have a "${FILTER_TYPE_LABELS[f.type]}" filter` : `${label(f.key)} cannot be filtered`);
  });
  return problems;
}

/* A configuration only names fields of the form. */
export function unknownKeys(config: DashboardConfig, catalog: CatalogField[]): string[] {
  const known = (k: string) => SYSTEM_KEYS.has(k) || catalog.some((f) => f.key === k);
  return [...new Set([...config.columns.map((c) => c.key), ...config.searchFields, ...config.filters.map((f) => f.key), ...config.charts.map((c) => c.key), config.sort.key].filter((k) => !known(k)))];
}
