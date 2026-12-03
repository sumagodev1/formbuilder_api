import { z } from 'zod';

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

/* Trimmed, non-empty text up to `max` characters. */
export const text = (label: string, max: number) => content(label, max, 1);

/* Optional text: '' and null become null. */
export const optionalText = (label: string, max: number) =>
  z.preprocess((v) => (v === '' ? null : v), content(label, max).nullable().optional());

/* A sign-in e-mail, lower case. */
export const email = z
  .string({ required_error: 'Email is required', invalid_type_error: 'Email must be text' })
  .trim()
  .toLowerCase()
  .min(1, 'Email is required')
  .max(254, 'Email must be at most 254 characters')
  .email('Enter a valid email address');

/* An id of a record: a malformed one is a record that does not exist (404), never a 500. */
export const UUID_RE = /^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
export const isUuid = (v: string) => UUID_RE.test(v);
export const uuid = (label = 'Id') =>
  z
    .string({ required_error: `${label} is required`, invalid_type_error: `${label} must be text` })
    .regex(UUID_RE, `${label} is not valid`)
    .transform((v) => v.toLowerCase());

export const idParams = z.object({ id: uuid() });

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
