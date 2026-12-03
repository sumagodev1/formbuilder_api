import { levelRank, type FieldLevel } from './permissions';

/*
 * The authority of a member in the active project, loaded from the database on every request (never from the token):
 * the union of what the member's roles allow, plus each role's narrower scopes.
 *
 * Policy (applied the same way to lists, details, search, filters, counts, charts, reports and exports):
 *  - Form scope: a role may be limited to some forms (`form_ids`); for any other form it grants nothing about applications.
 *  - Field access per role: the role's explicit level for a field (`field_access[formId][key]`) when it has one; otherwise
 *    `edit` if the role has applications.edit, else `view` if it has applications.view, else `none`. A field marked
 *    sensitive is at most `masked` for a role without applications.view_sensitive — an explicit level never lifts that.
 *  - Across roles: the highest level any applicable role gives (additive allow model).
 *  - Export: a field is exported by a role that has applications.export, applies to the form, gives the field at least
 *    `masked` and does not exclude it (`export_exclude[formId]`); masked stays masked in the file.
 *  - Record scope: ALL if any applicable role with applications.view has ALL; otherwise only assigned applications.
 */
export interface RoleGrant {
  id: string;
  name: string;
  systemKey: string | null;
  permissions: Set<string>;
  fieldAccess: Record<string, Record<string, FieldLevel>>;
  recordScope: 'ALL' | 'ASSIGNED';
  /* null = every form */
  formIds: string[] | null;
  exportExclude: Record<string, string[]>;
}

export class Access {
  readonly permissions: Set<string>;

  constructor(readonly roles: RoleGrant[]) {
    this.permissions = new Set(roles.flatMap((r) => [...r.permissions]));
  }

  get isProjectAdmin(): boolean {
    return this.roles.some((r) => r.systemKey === 'project_admin');
  }

  can(permission: string): boolean {
    return this.permissions.has(permission);
  }

  private rolesFor(formId: string | undefined): RoleGrant[] {
    return formId ? this.roles.filter((r) => !r.formIds || r.formIds.includes(formId)) : this.roles;
  }

  /* Whether any role lets the member see applications of this form. */
  formAllowed(formId: string): boolean {
    return this.rolesFor(formId).some((r) => r.permissions.has('applications.view'));
  }

  /* The forms the member's application roles are limited to; null = every form. */
  get formScope(): string[] | null {
    const viewers = this.roles.filter((r) => r.permissions.has('applications.view'));
    if (viewers.some((r) => !r.formIds)) return null;
    return [...new Set(viewers.flatMap((r) => r.formIds ?? []))];
  }

  /* Only the applications assigned to the member (for this form). */
  assignedOnlyFor(formId?: string): boolean {
    const viewers = this.rolesFor(formId).filter((r) => r.permissions.has('applications.view'));
    return viewers.length > 0 && viewers.every((r) => r.recordScope === 'ASSIGNED');
  }
  get assignedOnly(): boolean {
    return this.assignedOnlyFor(undefined);
  }

  private roleLevel(r: RoleGrant, formId: string, key: string, sensitive: boolean): FieldLevel {
    if (r.formIds && !r.formIds.includes(formId)) return 'none';
    let level: FieldLevel =
      r.fieldAccess[formId]?.[key] ?? (r.permissions.has('applications.edit') ? 'edit' : r.permissions.has('applications.view') ? 'view' : 'none');
    if (!r.permissions.has('applications.view')) level = 'none';
    if (sensitive && !r.permissions.has('applications.view_sensitive') && levelRank(level) > levelRank('masked')) level = 'masked';
    return level;
  }

  fieldLevel(formId: string, key: string, sensitive: boolean): FieldLevel {
    let best: FieldLevel = 'none';
    for (const r of this.roles) {
      const level = this.roleLevel(r, formId, key, sensitive);
      if (levelRank(level) > levelRank(best)) best = level;
    }
    return best;
  }

  /* The level a field is exported with: the highest among the roles that may export it ('none' = not exportable). */
  exportLevel(formId: string, key: string, sensitive: boolean): FieldLevel {
    let best: FieldLevel = 'none';
    for (const r of this.roles) {
      if (!r.permissions.has('applications.export')) continue;
      if (r.exportExclude[formId]?.includes(key)) continue;
      const level = this.roleLevel(r, formId, key, sensitive);
      if (levelRank(level) > levelRank(best)) best = level;
    }
    return best === 'edit' ? 'view' : best;
  }
}

/* A masked answer: the shape is kept, the content is not. */
export function maskValue(v: unknown): string {
  if (v === null || v === undefined || v === '') return '';
  const s = Array.isArray(v) ? `${v.length} item${v.length === 1 ? '' : 's'}` : String(v);
  if (Array.isArray(v)) return `•••• (${s})`;
  return s.length <= 4 ? '••••' : `••••${s.slice(-2)}`;
}
