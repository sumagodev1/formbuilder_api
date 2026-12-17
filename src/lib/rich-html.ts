import sanitizeHtml from 'sanitize-html';
import { z } from 'zod';
import { DESCRIPTION_TAGS, isRichHtml, richClasses, richExternal, richHref, richHtmlMax, richPlainText, richSrc, richStyle, RICH_ATTRIBUTES, RICH_CLASSES, RICH_STYLES, RICH_TAGS } from '../engine';
import { hasControlChars } from './text';

/*
 * Cleans a rich text of the website (HTML from the text editor) against the engine's vocabulary (engine/rich.ts) before
 * it is stored: unknown tags are dropped (scripts, styles and frames with their content), attributes, classes and
 * inline styles outside the lists are removed, links must be http(s), mailto:, tel: or #section, pictures must be the
 * project's own files (/api/v1/assets/<id>; which project's is checked by the caller). Older Markdown texts are left
 * as they are: they are never interpreted as HTML.
 */

const DIGITS = /^\d{1,5}$/;

const optionsFor = (tags: readonly string[]): sanitizeHtml.IOptions => ({
  allowedTags: [...tags],
  allowedAttributes: Object.fromEntries(tags.map((t) => [t, [...(RICH_ATTRIBUTES[t] ?? []), ...(RICH_CLASSES[t] ? ['class'] : []), ...(RICH_STYLES[t] ? ['style'] : [])]])),
  allowedSchemes: ['http', 'https', 'mailto', 'tel'],
  allowedSchemesAppliedToAttributes: ['href', 'src'],
  allowProtocolRelative: false,
  disallowedTagsMode: 'discard',
  nonTextTags: ['script', 'style', 'textarea', 'option', 'noscript', 'iframe', 'object', 'embed', 'template', 'svg', 'math', 'title', 'head'],
  transformTags: {
    a: (_tag, attribs) => {
      const href = (attribs.href ?? '').trim();
      const none: sanitizeHtml.Attributes = {};
      if (!href || !richHref(href)) return { tagName: 'span', attribs: none };
      const out: sanitizeHtml.Attributes = richExternal(href) ? { href, target: '_blank', rel: 'noopener noreferrer' } : { href };
      return { tagName: 'a', attribs: out };
    },
    img: (_tag, attribs) => {
      const src = (attribs.src ?? '').trim();
      if (!richSrc(src)) return { tagName: 'img', attribs: {} };
      const out: Record<string, string> = { src };
      if (attribs.alt) out.alt = attribs.alt.slice(0, 300);
      for (const k of ['width', 'height'] as const) if (attribs[k] && DIGITS.test(attribs[k])) out[k] = attribs[k];
      if (attribs.style) {
        const style = richStyle('img', attribs.style);
        if (style) out.style = style;
      }
      return { tagName: 'img', attribs: out };
    },
    '*': (tag, attribs) => {
      const out = { ...attribs };
      if (out.class !== undefined) {
        const cls = richClasses(tag, out.class);
        if (cls) out.class = cls;
        else delete out.class;
      }
      if (out.style !== undefined && tag !== 'img') {
        const style = richStyle(tag, out.style);
        if (style) out.style = style;
        else delete out.style;
      }
      for (const k of ['colspan', 'rowspan', 'start']) if (out[k] !== undefined && !DIGITS.test(out[k]!)) delete out[k];
      return { tagName: tag, attribs: out };
    },
  },
  /* A picture whose address was not a project file is dropped. */
  exclusiveFilter: (frame) => frame.tag === 'img' && !frame.attribs.src,
});
const OPTIONS = optionsFor(RICH_TAGS);
const DESCRIPTION_OPTIONS = optionsFor(DESCRIPTION_TAGS);

export function sanitizeRichHtml(value: string): string {
  if (!isRichHtml(value)) return value;
  return sanitizeHtml(value, OPTIONS).trim();
}

/*
 * A description: formatted text from the description editor (DESCRIPTION_TAGS: no headings, tables or pictures; links
 * to other sites open in a new tab), or plain text as before. Tags outside the list are dropped with their markup and
 * keep their text.
 */
export function sanitizeDescriptionHtml(value: string): string {
  if (!isRichHtml(value)) return value;
  return sanitizeHtml(value, DESCRIPTION_OPTIONS).trim();
}

/*
 * A description field of a request body. `max` counts the characters of its text, not of its formatting; the HTML may
 * be up to richHtmlMax(max). It is cleaned before it is stored; '' and a text with no words (an emptied editor) are null.
 */
export const optionalRichText = (label: string, max: number) =>
  z.preprocess(
    (v) => (v === '' ? null : v),
    z
      .string({ invalid_type_error: `${label} must be text` })
      .trim()
      .max(richHtmlMax(max), `${label} must be at most ${max} characters`)
      .refine((v) => !hasControlChars(v), `${label} contains characters that cannot be saved`)
      .transform((v) => sanitizeDescriptionHtml(v).normalize('NFC'))
      .refine((v) => richPlainText(v).length <= max, `${label} must be at most ${max} characters`)
      .transform((v) => (richPlainText(v).trim() ? v : null))
      .nullable()
      .optional(),
  );

/* A description inside a form's structure (pages, sections): the same, but absent instead of null when empty. */
export const richDescription = (max: number) =>
  z
    .string()
    .trim()
    .max(richHtmlMax(max))
    .transform((v) => sanitizeDescriptionHtml(v))
    .refine((v) => richPlainText(v).length <= max, `Must be at most ${max} characters`)
    .transform((v) => (richPlainText(v).trim() ? v : undefined));
