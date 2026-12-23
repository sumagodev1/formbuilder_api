import { z } from 'zod';
import { normaliseSlug, RESERVED_FORM_SLUGS, RESERVED_SLUGS, slugProblem } from '../engine/slugs';

/* The rules of public paths live in the shared engine (src/engine/slugs.ts), so the console checks them the same way. */
export { normaliseSlug, RESERVED_FORM_SLUGS, RESERVED_SLUGS, SLUG_RE } from '../engine/slugs';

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

export const slugSchema = (label: string, reserved: ReadonlySet<string>) =>
  z
    .string({ required_error: `${label} is required` })
    .transform(normaliseSlug)
    .superRefine((v, ctx) => {
      const problem = slugProblem(v, label, reserved);
      if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
    });

export const projectSlug = slugSchema('Public path', RESERVED_SLUGS);
export const formSlug = slugSchema('Form path', RESERVED_FORM_SLUGS);
