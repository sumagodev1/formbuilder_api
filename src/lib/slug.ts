import { z } from 'zod';

/*
 * Public paths: /{projectSlug} and /{projectSlug}/{formSlug}. Lower-case letters, digits and single hyphens, 2–60
 * characters, not starting or ending with a hyphen. Dots are not allowed (so a path never looks like a file or a domain).
 * Reserved paths of the platform itself can never be a project slug.
 */
export const SLUG_RE = /^[a-z0-9](?:[a-z0-9]|-(?!-)){0,58}[a-z0-9]$/;

export const RESERVED_SLUGS = new Set([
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
export const RESERVED_FORM_SLUGS = new Set(['api', 'login', 'logout', 'register', 'verify', 'resume', 'receipt', 'preview', 'files']);

/* A suggestion from a name: "Internship Program 2026" → "internship-program-2026". */
export function suggestSlug(name: string): string {
  const s = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '');
  return s.length >= 2 ? s : `${s || 'project'}-1`.slice(0, 60);
}

export const normaliseSlug = (v: string) => v.trim().toLowerCase();

export const slugSchema = (label: string, reserved: Set<string>) =>
  z
    .string({ required_error: `${label} is required` })
    .transform(normaliseSlug)
    .refine((v) => SLUG_RE.test(v), `${label}: use 2–60 lower-case letters, digits and single hyphens (not at the start or end)`)
    .refine((v) => !reserved.has(v), `${label}: this path is reserved`);

export const projectSlug = slugSchema('Public path', RESERVED_SLUGS);
export const formSlug = slugSchema('Form path', RESERVED_FORM_SLUGS);
