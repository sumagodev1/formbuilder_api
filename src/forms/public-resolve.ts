import { one, withSystem } from '../db/pool';
import type { PublicTarget } from '../http/api';
import { normaliseSlug } from '../lib/slug';

/*
 * The project and form a public path names, from the trusted slug tables only (never from anything else the candidate
 * sends). An old path (an alias) resolves to the same project/form and says where the canonical path is.
 */
export async function resolvePublicTarget(projectSlugRaw: string, formSlugRaw: string | undefined): Promise<PublicTarget | null> {
  const projectSlug = normaliseSlug(projectSlugRaw);
  const formSlug = formSlugRaw === undefined ? undefined : normaliseSlug(formSlugRaw);
  if (!/^[a-z0-9-]{1,60}$/.test(projectSlug) || (formSlug !== undefined && !/^[a-z0-9-]{1,60}$/.test(formSlug))) return null;
  return withSystem(async (db) => {
    const p = await one<{ project_id: string; is_primary: boolean; slug: string; default_form_id: string | null }>(
      `SELECT ps.project_id, ps.is_primary, p.slug, p.default_form_id
       FROM project_slugs ps JOIN projects p ON p.id = ps.project_id WHERE ps.slug = $1`,
      [projectSlug],
      db,
    );
    if (!p) return null;
    let formId: string | null = null;
    let formPrimary = true;
    let canonicalFormSlug: string | null = null;
    if (formSlug === undefined) formId = p.default_form_id;
    else {
      const f = await one<{ form_id: string; is_primary: boolean; slug: string }>(
        `SELECT fs.form_id, fs.is_primary, f.slug FROM form_slugs fs JOIN forms f ON f.id = fs.form_id WHERE fs.project_id = $1 AND fs.slug = $2`,
        [p.project_id, formSlug],
        db,
      );
      if (f) {
        formId = f.form_id;
        formPrimary = f.is_primary;
        canonicalFormSlug = f.slug;
      }
    }
    if (!formId) return null;
    const redirect = !p.is_primary || !formPrimary;
    return {
      projectId: p.project_id,
      formId,
      redirectTo: redirect ? `/${p.slug}${formSlug === undefined ? '' : `/${canonicalFormSlug}`}` : null,
    };
  });
}
