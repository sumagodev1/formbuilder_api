import { z } from 'zod';
import { isPhoneNumber, isRealDate } from '../engine/validate';

/*
 * Control characters other than tab and line breaks: PostgreSQL refuses NUL outright, which would otherwise be a 500 instead
 * of a 422 naming the field.
 */
export const hasControlChars = (v: string) =>
  [...v].some((ch) => {
    const c = ch.codePointAt(0) ?? 0;
    return (c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) || (c >= 0x7f && c <= 0x9f);
  });

const required = (label: string) => ({ required_error: `${label} is required`, invalid_type_error: `${label} must be text` });

/* Trimmed, storable text of min to max characters, composed (NFC). */
export const content = (label: string, max: number, min = 0) =>
  z
    .string(required(label))
    .trim()
    .min(min, min <= 1 ? `${label} is required` : `${label} must be at least ${min} characters`)
    .max(max, `${label} must be at most ${max} characters`)
    .refine((v) => !hasControlChars(v), `${label} contains characters that cannot be saved`)
    .transform((v) => v.normalize('NFC'));

/*
 * A password typed to sign in or to confirm an action: as typed (never trimmed), only "required" when empty. Its strength
 * is not checked here: that is passwordSchema, for a new password.
 */
export const enteredPassword = (label = 'Password') =>
  z.string(required(label)).min(1, `${label} is required`).max(200, `${label} must be at most 200 characters`);

/* Trimmed, non-empty text up to `max` characters. */
export const text = (label: string, max: number) => content(label, max, 1);

/* Optional text: '' and null become null. */
export const optionalText = (label: string, max: number) =>
  z.preprocess((v) => (v === '' ? null : v), content(label, max).nullable().optional());

/* A sign-in e-mail, lower case. One message per problem: an empty value is only "required", never also "not valid". */
export const email = z
  .string({ required_error: 'Email is required', invalid_type_error: 'Email must be text' })
  .trim()
  .toLowerCase()
  .min(1, 'Email is required')
  .max(254, 'Email must be at most 254 characters')
  .pipe(z.string().email('Enter a valid email address'));

/*
 * A person's name: letters of any script with their combining marks (Devanagari vowel signs, nukta, virama…), spaces and
 * the punctuation of names (. ' ’ -), with at least one letter. Digits-only or blank names are refused. One message each.
 */
const NAME_RE = /^(?:[\p{L}\p{M} .'’-]|\u200c|\u200d)+$/u;
export const personName = (label: string, max = 150) =>
  z
    .string(required(label))
    .trim()
    .transform((v) => v.normalize('NFC'))
    .superRefine((v, ctx) => {
      const fail = (message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, message });
      if (!v) return fail(`${label} is required`);
      if (v.length > max) return fail(`${label} must be at most ${max} characters`);
      if (!/\p{L}/u.test(v)) return fail(`${label} must contain at least one letter`);
      if (!NAME_RE.test(v)) return fail(`${label} can contain only letters, spaces and the characters . ' -`);
    });

/* An optional phone number in the format of phone fields ('' and null become null). */
export const optionalPhone = (label: string, message = `Enter a valid ${label.toLowerCase()} number`) =>
  z.preprocess(
    (v) => (typeof v === 'string' && !v.trim() ? null : v),
    z
      .string({ invalid_type_error: `${label} must be text` })
      .trim()
      .superRefine((v, ctx) => {
        if (v.length > 30 || !isPhoneNumber(v)) ctx.addIssue({ code: z.ZodIssueCode.custom, message });
      })
      .nullable()
      .optional(),
  );

/* An id of a record: a malformed one is a record that does not exist (404), never a 500. */
export const UUID_RE = /^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
export const isUuid = (v: string) => UUID_RE.test(v);
export const uuid = (label = 'Id') =>
  z
    .string({ required_error: `${label} is required`, invalid_type_error: `${label} must be text` })
    .regex(UUID_RE, `${label} is not valid`)
    .transform((v) => v.toLowerCase());

export const idParams = z.object({ id: uuid() });

/*
 * Wall-clock time YYYY-MM-DDTHH:MM (the value of a datetime-local input) on a day that exists: 31 February would otherwise
 * be saved as 3 March.
 */
const LOCAL_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
const isRealTime = (v: string) => isRealDate(v.slice(0, 10)) && Number(v.slice(11, 13)) < 24 && Number(v.slice(14)) < 60;
export const localTime = () =>
  z
    .string()
    .regex(LOCAL_TIME_RE, 'Use YYYY-MM-DDTHH:MM')
    .refine((v) => !LOCAL_TIME_RE.test(v) || isRealTime(v), 'Enter a date and time that exist');

/* #rrggbb */
export const color = (label: string) =>
  z
    .string()
    .trim()
    .regex(/^#[0-9a-fA-F]{6}$/, `${label} must be a colour like #1a73e8`)
    .transform((v) => v.toLowerCase());

/* An Indian mobile number: +91 / 0 prefix, spaces and dashes allowed, then 10 digits starting 6–9. */
export const normaliseMobile = (v: string) =>
  v
    .replace(/[\s()-]/g, '')
    .replace(/^\+?91(?=\d{10}$)/, '')
    .replace(/^0(?=\d{10}$)/, '');
export const MOBILE_RE = /^[6-9]\d{9}$/;
