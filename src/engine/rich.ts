/*
 * Rich texts of a project website, written in the builder with the text editor (CKEditor 5). They are HTML, but only
 * the small vocabulary below: the editor offers nothing else, the server cleans every rich text against it before
 * storing it (sanitize-html), and the website cleans it again before showing it (DOMPurify). No script, event handler,
 * frame, form, foreign picture or free CSS can pass: links are http(s), mailto:, tel: or a section of the page,
 * pictures are the project's own files, classes and inline styles come from fixed lists.
 *
 * Texts written before the editor existed are the safe Markdown subset. They stay valid and are shown as before;
 * isRichHtml() tells the two apart (editor HTML always starts with a tag), and markdownToHtml() turns an old text into
 * HTML when it is opened in the editor.
 */

/* How much a rich field may contain; the builder picks the editor's toolbar from it. */
export const RICH_LEVELS = ['line', 'short', 'long', 'full'] as const;
export type RichLevel = (typeof RICH_LEVELS)[number];

/* The editor's tools a project can switch on or off (Website → Page → Text editor). Bold and italic are always there. */
export const EDITOR_TOOLS = [
  ['emphasis', 'Underline and strike-through'],
  ['colours', 'Text colour and highlighting'],
  ['links', 'Links'],
  ['lists', 'Bulleted and numbered lists'],
  ['alignment', 'Alignment (left, centre, right, justified)'],
  ['headings', 'Headings'],
  ['fontSize', 'Text size'],
  ['quotes', 'Quotes'],
  ['lines', 'Horizontal lines'],
  ['tables', 'Tables'],
  ['pictures', 'Pictures'],
] as const;
export type EditorTool = (typeof EDITOR_TOOLS)[number][0];
export const EDITOR_TOOL_IDS: readonly EditorTool[] = EDITOR_TOOLS.map((t) => t[0]);

/* The most a field of each level can have. */
const LINE: EditorTool[] = ['emphasis', 'colours', 'links'];
const SHORT: EditorTool[] = [...LINE, 'lists', 'alignment'];
const LONG: EditorTool[] = [...SHORT, 'headings', 'fontSize', 'quotes', 'lines'];
export const LEVEL_TOOLS: Record<RichLevel, readonly EditorTool[]> = { line: LINE, short: SHORT, long: LONG, full: [...LONG, 'tables', 'pictures'] };

/*
 * Descriptions (of projects, plans, forms and their pages, lists, roles…): formatted text with links, without
 * headings, tables or pictures. Besides these tools the description editor offers the fonts of RICH_FONTS.
 */
export const DESCRIPTION_TOOLS: readonly EditorTool[] = ['emphasis', 'fontSize', 'colours', 'links', 'lists', 'alignment', 'quotes'];

/* The tools of a field: what its level allows and the project has switched on (all when the project chose nothing). */
export const toolsFor = (level: RichLevel, enabled?: readonly string[] | null): EditorTool[] => LEVEL_TOOLS[level].filter((t) => !enabled || enabled.includes(t));

/* ------------------------------------------------------------------------------------------------ vocabulary */

/* What a description may contain (a subset of RICH_TAGS). */
export const DESCRIPTION_TAGS = ['p', 'br', 'strong', 'em', 'u', 's', 'a', 'span', 'mark', 'ul', 'ol', 'li', 'blockquote'] as const;

export const RICH_TAGS = ['p', 'br', 'strong', 'em', 'u', 's', 'a', 'span', 'mark', 'ul', 'ol', 'li', 'h2', 'h3', 'h4', 'blockquote', 'hr', 'figure', 'figcaption', 'img', 'table', 'thead', 'tbody', 'tr', 'th', 'td'] as const;

/* Attributes besides class and style (those are checked value by value below). */
export const RICH_ATTRIBUTES: Readonly<Record<string, readonly string[]>> = {
  a: ['href', 'target', 'rel'],
  img: ['src', 'alt', 'width', 'height'],
  th: ['colspan', 'rowspan'],
  td: ['colspan', 'rowspan'],
  ol: ['start'],
};

/* Alignment is stored as classes (the editor is configured so), never as free CSS. */
export const RICH_ALIGN = ['ws-al-left', 'ws-al-center', 'ws-al-right', 'ws-al-justify'] as const;
export const RICH_CLASSES: Readonly<Record<string, readonly string[]>> = {
  p: RICH_ALIGN,
  h2: RICH_ALIGN,
  h3: RICH_ALIGN,
  h4: RICH_ALIGN,
  span: ['text-tiny', 'text-small', 'text-big', 'text-huge'],
  mark: ['marker-yellow', 'marker-green', 'marker-pink', 'marker-blue', 'pen-red', 'pen-green'],
  figure: ['image', 'table', 'image_resized', 'image-style-side', 'image-style-align-left', 'image-style-align-center', 'image-style-align-right', 'image-style-block-align-left', 'image-style-block-align-right'],
};

const COLOUR =
  /^(#[0-9a-f]{3,8}|rgba?\(\s*\d{1,3}%?\s*,\s*\d{1,3}%?\s*,\s*\d{1,3}%?\s*(,\s*(0|1|0?\.\d{1,3})\s*)?\)|hsla?\(\s*\d{1,3}(\.\d{1,3})?\s*,\s*\d{1,3}(\.\d{1,3})?%\s*,\s*\d{1,3}(\.\d{1,3})?%\s*(,\s*(0|1|0?\.\d{1,3})\s*)?\))$/i;
const WIDTH = /^\d{1,4}(\.\d{1,2})?(%|px)$/;
const RATIO = /^\d{1,5}(\.\d{1,3})?\s*\/\s*\d{1,5}(\.\d{1,3})?$/;
/*
 * The fonts a text may be set in (descriptions offer them): common system fonts with fallbacks, as the editor writes
 * them. Only these exact lists pass, with or without quotes around a name.
 */
export const RICH_FONTS = [
  { label: 'Arial', value: 'Arial, Helvetica, sans-serif' },
  { label: 'Georgia', value: 'Georgia, serif' },
  { label: 'Times New Roman', value: 'Times New Roman, Times, serif' },
  { label: 'Verdana', value: 'Verdana, Geneva, sans-serif' },
  { label: 'Tahoma', value: 'Tahoma, Geneva, sans-serif' },
  { label: 'Trebuchet MS', value: 'Trebuchet MS, Helvetica, sans-serif' },
  { label: 'Courier New', value: 'Courier New, Courier, monospace' },
] as const;
const FONT = new RegExp(
  `^(${RICH_FONTS.map((f) =>
    f.value
      .split(', ')
      .map((name) => `['"]?${name}['"]?`)
      .join('\\s*,\\s*'),
  ).join('|')})$`,
  'i',
);

/* Inline styles: property → allowed value, per tag. */
export const RICH_STYLES: Readonly<Record<string, Readonly<Record<string, RegExp>>>> = {
  span: { color: COLOUR, 'background-color': COLOUR, 'font-family': FONT },
  figure: { width: WIDTH },
  img: { 'aspect-ratio': RATIO },
};

/* Pictures in rich texts: the project's own files, always stored by this path (the website maps it to the API). */
export const RICH_ASSET_PATH = '/api/v1/assets/';
const ASSET_SRC = /^\/api\/v1\/assets\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const ANCHOR_HREF = /^#[a-z][a-z0-9-]{0,39}$/;

/* A link an administrator may type: http(s), mailto: or tel: (no javascript:, data: or relative paths). */
export function safeLink(v: string): boolean {
  const s = v.trim();
  if (/^mailto:[^\s<>"]{3,254}$/i.test(s)) return true;
  if (/^tel:\+?[0-9 ()-]{3,30}$/i.test(s)) return true;
  try {
    const u = new URL(s);
    return (u.protocol === 'https:' || u.protocol === 'http:') && !!u.hostname;
  } catch {
    return false;
  }
}

/* A link in a rich text: what safeLink() allows, or a section of the page (#anchor). */
export const richHref = (href: string): boolean => href.length <= 500 && (ANCHOR_HREF.test(href.trim()) || safeLink(href));
export const richExternal = (href: string): boolean => /^https?:/i.test(href.trim());
/* A picture in a rich text: one of the project's files. */
export const richSrc = (src: string): boolean => ASSET_SRC.test(src.trim());

/* The allowed declarations of an inline style ("" when none is left). */
export function richStyle(tag: string, style: string): string {
  const allowed = RICH_STYLES[tag];
  if (!allowed) return '';
  const out: string[] = [];
  for (const decl of style.split(';')) {
    const i = decl.indexOf(':');
    if (i < 0) continue;
    const prop = decl.slice(0, i).trim().toLowerCase();
    const value = decl.slice(i + 1).trim();
    const re = allowed[prop];
    if (re && re.test(value)) out.push(`${prop}:${value}`);
  }
  return out.join(';');
}

/* The allowed classes of an element ("" when none is left). */
export const richClasses = (tag: string, cls: string): string =>
  cls
    .split(/\s+/)
    .filter((c) => c && (RICH_CLASSES[tag] ?? []).includes(c))
    .join(' ');

/* ----------------------------------------------------------------------------------------------- texts */

/* Editor HTML (as opposed to an older Markdown text). */
export const isRichHtml = (v: string): boolean => /^\s*</.test(v);

const decode = (s: string) =>
  s
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&amp;/g, '&');

/* The plain text of a rich text (for lengths, lists in the builder and search results). */
export function richPlainText(v: string): string {
  if (!v) return '';
  if (!isRichHtml(v))
    return v
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/\*([^*]+)\*/g, '$1')
      .replace(/^#{1,4} /gm, '')
      .trim();
  return decode(
    v
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|h[1-6]|li|blockquote|tr|figcaption)>/gi, '\n')
      .replace(/<[^>]*>/g, ''),
  )
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/* The longest HTML a rich field of `max` characters of text may be (formatting adds markup). */
export const richHtmlMax = (max: number): number => max * 8 + 2000;

/* The project files a rich text shows as pictures. */
export function richImageIds(v: string): string[] {
  if (!v || !isRichHtml(v)) return [];
  const out: string[] = [];
  for (const m of v.matchAll(/<img\b[^>]*?\ssrc\s*=\s*["']?([^"'\s>]+)/gi)) {
    const id = ASSET_SRC.exec(m[1]!.trim())?.[1];
    if (id) out.push(id.toLowerCase());
  }
  return out;
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function inlineMd(text: string): string {
  const re = /(\*\*[^*]+\*\*|\*[^*]+\*|\[[^\]]+\]\((?:https?:\/\/|mailto:)[^)\s]+\))/g;
  let out = '';
  let last = 0;
  for (const m of text.matchAll(re)) {
    out += esc(text.slice(last, m.index));
    const t = m[0];
    if (t.startsWith('**')) out += `<strong>${esc(t.slice(2, -2))}</strong>`;
    else if (t.startsWith('*')) out += `<em>${esc(t.slice(1, -1))}</em>`;
    else {
      const [, label, href] = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(t)!;
      out += `<a href="${esc(href!)}">${esc(label!)}</a>`;
    }
    last = m.index! + t.length;
  }
  return out + esc(text.slice(last));
}

/* An older Markdown text as editor HTML: the same paragraphs, lists, headings, bold, italic and links. */
export function markdownToHtml(md: string): string {
  if (!md || !md.trim()) return '';
  if (isRichHtml(md)) return md;
  return md
    .replace(/\r\n/g, '\n')
    .split(/\n{2,}/)
    .filter((b) => b.trim())
    .map((b) => {
      const lines = b.split('\n');
      if (lines.every((l) => /^\s*[-*] /.test(l))) return `<ul>${lines.map((l) => `<li>${inlineMd(l.replace(/^\s*[-*] /, ''))}</li>`).join('')}</ul>`;
      if (lines.every((l) => /^\s*\d+[.)] /.test(l))) return `<ol>${lines.map((l) => `<li>${inlineMd(l.replace(/^\s*\d+[.)] /, ''))}</li>`).join('')}</ol>`;
      if (/^#{1,4} /.test(b)) return `<h3>${inlineMd(b.replace(/^#{1,4} /, ''))}</h3>`;
      return `<p>${lines.map(inlineMd).join('<br>')}</p>`;
    })
    .join('');
}
