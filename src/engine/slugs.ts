/*
 * Public paths: /{projectSlug} and /{projectSlug}/{formSlug}. Lower-case letters, digits and single hyphens, 2–60
 * characters, not starting or ending with a hyphen. Dots are not allowed (so a path never looks like a file or a domain).
 * Reserved paths of the platform itself can never be a project slug. Shared by the API, which enforces them, and by the
 * console, which checks a typed path before it sends it (same rule, same wording).
 */
export const SLUG_RE = /^[a-z0-9](?:[a-z0-9]|-(?!-)){0,58}[a-z0-9]$/;

export const RESERVED_SLUGS: ReadonlySet<string> = new Set([
  'api',
  'manage',
  'super-admin',
  'superadmin',
  'admin',
  'administrator',
  'login',
  'logout',
  'signin',
  'signup',
  'register',
  'auth',
  'account',
  'accounts',
  'static',
  'assets',
  'public',
  'files',
  'file',
  'uploads',
  'media',
  'docs',
  'health',
  'status',
  'favicon-ico',
  'robots-txt',
  'sitemap',
  'index',
  'app',
  'www',
  'mail',
  'support',
  'help',
  'about',
  'terms',
  'privacy',
  'pricing',
  'platform',
  'dashboard',
  'settings',
  'new',
  'edit',
  'null',
  'undefined',
]);

/* Form slugs that would clash with the candidate pages of a project. */
export const RESERVED_FORM_SLUGS: ReadonlySet<string> = new Set(['api', 'login', 'logout', 'register', 'verify', 'resume', 'receipt', 'preview', 'files']);

export const normaliseSlug = (v: string) => v.trim().toLowerCase();

/* What is wrong with a path (after normaliseSlug), in the words the API answers with; null when it can be used. */
export function slugProblem(slug: string, label: string, reserved: ReadonlySet<string>): string | null {
  if (!SLUG_RE.test(slug)) return `${label}: use 2–60 lower-case letters, digits and single hyphens (not at the start or end)`;
  if (reserved.has(slug)) return `${label}: this path is reserved`;
  return null;
}
