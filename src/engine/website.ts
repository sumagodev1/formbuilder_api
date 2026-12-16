/*
 * A project's public website (shown at /{projectSlug} before its forms when the project turns it on): theme, header,
 * sections and footer, all declarative data. There is no script or CSS of the administrator anywhere: longer texts are
 * rich texts from the text editor, HTML of a small fixed vocabulary that is cleaned on the server and again on the page
 * (see rich.ts; older texts are a safe Markdown subset), colours are #rrggbb, fonts, sizes, icons and section types come
 * from fixed lists, links are http(s), mailto: or tel: addresses, a section of the page or one of the project's own forms.
 *
 * The section catalogue below drives both sides: the builder draws its editors from it and the server (and the builder,
 * before saving) checks a website against it with checkSite().
 */

import { EDITOR_TOOL_IDS, isRichHtml, richHtmlMax, richImageIds, richPlainText, safeLink, type EditorTool, type RichLevel } from './rich';

export const SITE_ICONS = [
  'cap', 'check', 'clock', 'calendar', 'user-check', 'briefcase', 'code', 'cpu', 'bar', 'trend', 'pie', 'db', 'layers',
  'coffee', 'network', 'monitor', 'server', 'globe', 'tool', 'users', 'user', 'clipboard', 'box', 'target', 'star',
  'message', 'grid', 'book', 'gift', 'pin', 'id', 'file', 'home', 'photo', 'shield', 'wallet', 'ban', 'edit', 'send',
  'search', 'flag', 'info', 'zap', 'mic', 'folder', 'compass', 'lock', 'bug', 'mail', 'phone', 'heart', 'award',
] as const;
export type SiteIcon = (typeof SITE_ICONS)[number];

export const SITE_FONTS = ['system', 'inter', 'roboto', 'open-sans', 'lato', 'noto-sans', 'poppins', 'merriweather', 'montserrat', 'playfair-display', 'nunito', 'raleway'] as const;
export type SiteFont = (typeof SITE_FONTS)[number];
export const TEXT_SIZES = ['xs', 'sm', 'md', 'lg', 'xl', '2xl', '3xl', '4xl'] as const;
export type TextSize = (typeof TEXT_SIZES)[number];
export const FONT_WEIGHTS = ['normal', 'medium', 'semibold', 'bold', 'extrabold'] as const;
export type FontWeight = (typeof FONT_WEIGHTS)[number];
export const BUTTON_ACTIONS = ['apply', 'register', 'login', 'section', 'url'] as const;
export type ButtonAction = (typeof BUTTON_ACTIONS)[number];
export const BUTTON_VARIANTS = ['primary', 'secondary', 'outline', 'light'] as const;
export const BACKGROUNDS = ['white', 'soft', 'dark', 'brand', 'custom', 'image'] as const;

export interface TextStyle {
  color?: string | null;
  size?: TextSize | null;
  weight?: FontWeight | null;
  font?: SiteFont | null;
  italic?: boolean;
  uppercase?: boolean;
}

/* A button: where it leads is resolved on the page, never stored as a free address except for action "url". */
export interface SiteButton {
  label: string;
  action: ButtonAction;
  /* apply / register / login: a form of the project by its public path; empty = the project's default form. */
  form?: string | null;
  /* section: the anchor of a section of this page. */
  section?: string | null;
  /* url: an http(s), mailto: or tel: address. */
  url?: string | null;
  variant: (typeof BUTTON_VARIANTS)[number];
}

export interface SectionStyle {
  background: (typeof BACKGROUNDS)[number];
  backgroundColor?: string | null;
  backgroundImage?: string | null;
  /* Darkening of a background image, in percent. */
  overlay?: number;
  textColor?: string | null;
  eyebrow?: TextStyle;
  title?: TextStyle;
  body?: TextStyle;
  align?: 'left' | 'center';
  padding?: 'sm' | 'md' | 'lg' | 'xl';
  width?: 'narrow' | 'normal' | 'wide';
}

export type SectionType = (typeof SECTION_TYPES)[number];
export const SECTION_TYPES = [
  'hero',
  'about',
  'cards',
  'features',
  'facts',
  'timeline',
  'checklist',
  'iconList',
  'steps',
  'highlights',
  'faq',
  'cta',
  'richText',
  'gallery',
  'contact',
  'notices',
  'downloads',
  'testimonials',
  'logos',
  'video',
  'countdown',
  'liveStats',
  'customContent',
] as const;

/* When something is shown: from / until (ISO times in UTC); empty = no limit. */
export interface SiteSchedule {
  from?: string | null;
  until?: string | null;
}

export interface SiteSection {
  id: string;
  type: SectionType;
  enabled: boolean;
  /* The section's address on the page (#anchor), also used by menu entries and buttons. */
  anchor: string;
  nav: { show: boolean; label: string };
  style: SectionStyle;
  content: Record<string, unknown>;
  schedule?: SiteSchedule;
}

/* A thin bar above the header for the most important notice ("Last date to apply: 30 December"). */
export interface SiteAnnouncement {
  enabled: boolean;
  text: string;
  buttons: SiteButton[];
  background?: string | null;
  color?: string | null;
  /* Visitors may close it (for this visit). */
  dismissible: boolean;
  schedule?: SiteSchedule;
}

export interface SiteTheme {
  primary: string;
  accent: string;
  dark: string;
  heading: string;
  text: string;
  muted: string;
  background: string;
  soft: string;
  border: string;
  headingFont: SiteFont;
  bodyFont: SiteFont;
  baseSize: number;
  radius: number;
  buttonShape: 'rounded' | 'pill' | 'square';
  buttonUppercase: boolean;
  headerStyle: 'light' | 'dark' | 'brand';
}

export interface SiteHeader {
  logo: string | null;
  titleLine1: string;
  titleLine2: string;
  showTitle: boolean;
  showNav: boolean;
  sticky: boolean;
  buttons: SiteButton[];
  /* Phones: the header buttons stay at the bottom of the screen. */
  mobileBar: boolean;
}

export interface SiteFooter {
  enabled: boolean;
  description: string;
  showQuickLinks: boolean;
  quickLinksTitle: string;
  showContact: boolean;
  contactTitle: string;
  email: string;
  phone: string;
  address: string;
  ctaTitle: string;
  ctaText: string;
  buttons: SiteButton[];
  copyright: string;
  note: string;
}

/* The text editor of this website's builder: which of its tools the project uses (none chosen = all). */
export interface SiteEditor {
  tools: EditorTool[];
}

export interface SiteConfig {
  version: 1;
  theme: SiteTheme;
  editor?: SiteEditor;
  seo: { title: string; description: string; favicon: string | null };
  announcement?: SiteAnnouncement;
  header: SiteHeader;
  sections: SiteSection[];
  footer: SiteFooter;
  backToTop: boolean;
}

/* ------------------------------------------------------------------------------------------------ the catalogue */

export type SiteField =
  | { key: string; label: string; kind: 'text'; max: number; hint?: string }
  /* A rich text from the text editor; `max` counts its text, `level` decides which tools the editor offers. */
  | { key: string; label: string; kind: 'rich'; max: number; level: RichLevel; hint?: string }
  | { key: string; label: string; kind: 'icon' }
  | { key: string; label: string; kind: 'image' }
  | { key: string; label: string; kind: 'toggle' }
  | { key: string; label: string; kind: 'number'; min: number; max: number }
  | { key: string; label: string; kind: 'select'; options: ReadonlyArray<readonly [string, string]> }
  | { key: string; label: string; kind: 'strings'; max: number; itemMax: number }
  | { key: string; label: string; kind: 'buttons'; max: number }
  | { key: string; label: string; kind: 'items'; max: number; itemLabel: string; fields: SiteField[] }
  | { key: string; label: string; kind: 'group'; fields: SiteField[] }
  /* A PDF (or picture) of the project that visitors can open or download. */
  | { key: string; label: string; kind: 'document' }
  /* A calendar date, YYYY-MM-DD. */
  | { key: string; label: string; kind: 'date' }
  /* One of the project's forms by its public path; empty = the default form. */
  | { key: string; label: string; kind: 'form' }
  /* An https://, mailto: or tel: address (empty = none). */
  | { key: string; label: string; kind: 'link' }
  /* A YouTube or Vimeo address. */
  | { key: string; label: string; kind: 'video' };

export interface SectionSpec {
  type: SectionType;
  label: string;
  description: string;
  icon: SiteIcon;
  /* Has the common eyebrow / title / subtitle head. */
  head: boolean;
  fields: SiteField[];
  style: SectionStyle;
  content: Record<string, unknown>;
}

const t = (key: string, label: string, max: number, hint?: string): SiteField => ({ key, label, kind: 'text', max, hint });
/* Rich text: short texts get lists and alignment, longer ones headings, sizes, quotes and lines, the longest tables and pictures. */
const md = (key: string, label: string, max: number, hint?: string, level?: RichLevel): SiteField => ({ key, label, kind: 'rich', max, level: level ?? (max >= 4000 ? 'full' : max >= 1000 ? 'long' : 'short'), hint });
const icon = (key = 'icon', label = 'Icon'): SiteField => ({ key, label, kind: 'icon' });
const image = (key = 'image', label = 'Image'): SiteField => ({ key, label, kind: 'image' });
const toggle = (key: string, label: string): SiteField => ({ key, label, kind: 'toggle' });
const strings = (key: string, label: string, max: number, itemMax = 60): SiteField => ({ key, label, kind: 'strings', max, itemMax });
const buttons = (key: string, label: string, max: number): SiteField => ({ key, label, kind: 'buttons', max });
const items = (key: string, label: string, itemLabel: string, max: number, fields: SiteField[]): SiteField => ({ key, label, kind: 'items', itemLabel, max, fields });
const group = (key: string, label: string, fields: SiteField[]): SiteField => ({ key, label, kind: 'group', fields });
const select = (key: string, label: string, options: ReadonlyArray<readonly [string, string]>): SiteField => ({ key, label, kind: 'select', options });
const columns = (values: string[]) => select('columns', 'Columns on wide screens', values.map((v) => [v, v] as const));
const doc = (key = 'document', label = 'Document (PDF)'): SiteField => ({ key, label, kind: 'document' });
const date = (key = 'date', label = 'Date'): SiteField => ({ key, label, kind: 'date' });
const formField = (key = 'form', label = 'Form'): SiteField => ({ key, label, kind: 'form' });
const link = (key = 'link', label = 'Link (https://, mailto: or tel:)'): SiteField => ({ key, label, kind: 'link' });
/* Live numbers a website may show: aggregate counts of a form only, never anybody's answers. */
export const LIVE_METRICS = [
  ['submitted', 'Applications received'],
  ['seatsLeft', 'Seats left (hard cap minus submissions)'],
  ['target', 'Target'],
  ['daysLeft', 'Days left until the form closes'],
] as const;
const note = [t('noteTitle', 'Note: heading', 80), md('noteText', 'Note: text', 600)];
const inlineCta = group('cta', 'Call to action strip', [toggle('enabled', 'Show'), t('title', 'Heading', 120), md('text', 'Text', 300), buttons('buttons', 'Buttons', 2)]);

const btn = (label: string, action: ButtonAction, variant: SiteButton['variant'] = 'primary', extra: Partial<SiteButton> = {}): SiteButton => ({ label, action, variant, form: null, section: null, url: null, ...extra });
const applyBtn = (label = 'Apply now') => btn(label, 'apply');
const loginBtn = (label = 'Login') => btn(label, 'login', 'secondary');
const plain: SectionStyle = { background: 'white', align: 'center', padding: 'lg', width: 'normal' };
const soft: SectionStyle = { ...plain, background: 'soft' };

export const SECTION_SPECS: Record<SectionType, SectionSpec> = {
  hero: {
    type: 'hero',
    label: 'Hero banner',
    description: 'The first screen: badge, big title, tagline, text, buttons, a highlight card or picture, and key numbers.',
    icon: 'star',
    head: false,
    fields: [
      t('badgeTag', 'Badge: tag', 30),
      t('badgeText', 'Badge: text', 120),
      t('titleLine1', 'Title, first line', 120),
      t('titleLine2', 'Title, second line (accent colour)', 120),
      md('tagline', 'Tagline', 240),
      md('body', 'Text', 2000),
      buttons('buttons', 'Buttons', 3),
      md('note', 'Small note under the buttons', 300),
      select('side', 'Beside the text', [['card', 'Highlight card'], ['image', 'Picture'], ['none', 'Nothing']]),
      image('image', 'Picture (when "Picture" is chosen)'),
      group('card', 'Highlight card', [t('kicker', 'Small heading', 60), t('title', 'Title', 120), icon(), items('items', 'Lines', 'Line', 10, [icon(), md('text', 'Text', 120)]), strings('chips', 'Chips under the lines', 6, 40)]),
      items('stats', 'Key numbers', 'Number', 6, [icon(), t('value', 'Value', 30), t('label', 'Label', 60)]),
    ],
    style: { ...plain, background: 'soft', align: 'left', padding: 'md' },
    content: {
      badgeTag: 'NEW',
      badgeText: 'Applications are open',
      titleLine1: 'Your title here',
      titleLine2: 'and its second line',
      tagline: 'One sentence that says what this is and who it is for.',
      body: 'Explain the opportunity in two or three sentences. Use **bold** for what matters most.',
      buttons: [applyBtn(), loginBtn()],
      note: '',
      side: 'card',
      image: null,
      card: { kicker: 'At a glance', title: 'What you get', icon: 'cap', items: [{ icon: 'check', text: 'First highlight' }, { icon: 'check', text: 'Second highlight' }, { icon: 'check', text: 'Third highlight' }], chips: [] },
      stats: [{ icon: 'calendar', value: '3', label: 'Months' }, { icon: 'users', value: '500+', label: 'Participants' }, { icon: 'gift', value: 'Free', label: 'Of cost' }],
    },
  },
  about: {
    type: 'about',
    label: 'Text with highlights',
    description: 'An introduction: lead sentence, text, keyword chips and a column of highlight cards or a picture.',
    icon: 'info',
    head: true,
    fields: [md('lead', 'Lead sentence', 600), md('body', 'Text', 4000), strings('chips', 'Keyword chips', 10, 40), items('items', 'Highlight cards', 'Card', 6, [icon(), t('title', 'Title', 120), md('text', 'Text', 400)]), image('image', 'Picture (instead of the cards)'), select('layout', 'Text on the', [['left', 'Left'], ['right', 'Right']])],
    style: { ...plain, align: 'left' },
    content: { eyebrow: 'About', title: 'About us', subtitle: '', lead: 'A short lead sentence.', body: 'Tell visitors who you are and what you offer.', chips: [], items: [{ icon: 'target', title: 'Our aim', text: 'What you want to achieve.' }, { icon: 'users', title: 'Who it is for', text: 'Who should apply.' }], image: null, layout: 'left' },
  },
  cards: {
    type: 'cards',
    label: 'Cards',
    description: 'Courses, programmes, products or offers: cards with an icon, badge, text, tags and a button.',
    icon: 'grid',
    head: true,
    fields: [items('items', 'Cards', 'Card', 24, [icon(), t('badge', 'Badge', 30), t('title', 'Title', 160), md('text', 'Text', 600), strings('tags', 'Tags', 8, 40), buttons('buttons', 'Button', 1)]), columns(['2', '3', '4']), md('note', 'Note under the cards', 600)],
    style: soft,
    content: { eyebrow: 'Programmes', title: 'Choose your path', subtitle: 'Every option at a glance.', items: [1, 2, 3].map((n) => ({ icon: 'code', badge: `No. ${n}`, title: `Option ${n}`, text: 'A short description.', tags: ['Tag'], buttons: [applyBtn('Apply')] })), columns: '3', note: '' },
  },
  features: {
    type: 'features',
    label: 'Feature grid',
    description: 'Benefits or reasons to join: a grid of icons with short titles.',
    icon: 'gift',
    head: true,
    fields: [items('items', 'Features', 'Feature', 20, [icon(), t('title', 'Title', 120), md('text', 'Text', 300)]), columns(['2', '3', '4', '5']), toggle('numbered', 'Show numbers'), ...note],
    style: soft,
    content: { eyebrow: 'Benefits', title: 'Why join?', subtitle: '', items: ['Free of cost', 'Expert trainers', 'Practical projects', 'Certificate', 'Career support'].map((x, i) => ({ icon: (['gift', 'users', 'box', 'award', 'briefcase'] as const)[i], title: x, text: '' })), columns: '5', numbered: true, noteTitle: '', noteText: '' },
  },
  facts: {
    type: 'facts',
    label: 'Facts and stages',
    description: 'Key facts as tiles, an optional split bar (for example theory / practice) and a numbered list of stages.',
    icon: 'bar',
    head: true,
    fields: [
      items('facts', 'Fact tiles', 'Fact', 8, [icon(), t('label', 'Label', 60), t('value', 'Value', 40)]),
      group('split', 'Split bar', [toggle('enabled', 'Show'), t('leftLabel', 'Left label', 40), t('rightLabel', 'Right label', 40), { key: 'leftPercent', label: 'Left share (%)', kind: 'number', min: 0, max: 100 }]),
      t('highlightTitle', 'Highlight: heading', 120),
      md('highlightText', 'Highlight: text', 600),
      t('stagesTitle', 'Stages: heading', 120),
      items('stages', 'Stages', 'Stage', 12, [t('title', 'Title', 120), md('text', 'Text', 300)]),
    ],
    style: plain,
    content: { eyebrow: 'Structure', title: 'How it works', subtitle: '', facts: [{ icon: 'calendar', label: 'Duration', value: '3 Months' }, { icon: 'clock', label: 'Hours', value: '300' }], split: { enabled: true, leftLabel: 'Theory', rightLabel: 'Practical', leftPercent: 60 }, highlightTitle: '', highlightText: '', stagesTitle: 'Stages', stages: [{ title: 'Foundations', text: 'Where everyone starts.' }, { title: 'Practice', text: 'Hands-on work.' }, { title: 'Final project', text: 'Show what you learned.' }] },
  },
  timeline: {
    type: 'timeline',
    label: 'Phases',
    description: 'A horizontal track of phases such as months, rounds or semesters, each with points.',
    icon: 'calendar',
    head: true,
    fields: [items('items', 'Phases', 'Phase', 6, [t('label', 'Label', 40), t('title', 'Title', 120), strings('points', 'Points', 8, 60)]), md('note', 'Note', 300)],
    style: plain,
    content: { eyebrow: 'Journey', title: 'Phase by phase', subtitle: '', items: [1, 2, 3].map((n) => ({ label: `Month ${n}`, title: `Phase ${n}`, points: ['First point', 'Second point'] })), note: '' },
  },
  checklist: {
    type: 'checklist',
    label: 'Checklist with summary',
    description: 'Eligibility or requirements: a list with icons and chips, and a dark summary card with buttons.',
    icon: 'check',
    head: true,
    fields: [
      items('items', 'Items', 'Item', 12, [icon(), t('title', 'Title', 120), md('text', 'Text', 500), strings('chips', 'Chips', 10, 40)]),
      md('finePrint', 'Fine print', 600),
      group('summary', 'Summary card', [toggle('enabled', 'Show'), t('kicker', 'Small heading', 60), t('title', 'Title', 120), items('rows', 'Rows', 'Row', 10, [t('label', 'Label', 60), t('value', 'Value', 160)]), md('note', 'Note', 300), buttons('buttons', 'Buttons', 2)]),
    ],
    style: plain,
    content: { eyebrow: 'Eligibility', title: 'Who can apply?', subtitle: 'Candidates must fulfil every condition:', items: [{ icon: 'pin', title: 'Residence', text: 'Where applicants must live.', chips: [] }, { icon: 'calendar', title: 'Age', text: 'The age range.', chips: [] }], finePrint: '', summary: { enabled: true, kicker: 'Quick reference', title: 'At a glance', rows: [{ label: 'Age', value: '18 – 35 years' }], note: '', buttons: [applyBtn(), btn('Login', 'login', 'light')] } },
  },
  iconList: {
    type: 'iconList',
    label: 'Icon list',
    description: 'Documents to keep ready or any list: tiles with an icon and a line of text, a note and a call to action.',
    icon: 'file',
    head: true,
    fields: [items('items', 'Items', 'Item', 16, [icon(), md('text', 'Text', 300)]), columns(['2', '3', '4']), toggle('numbered', 'Show numbers'), ...note, inlineCta],
    style: soft,
    content: { eyebrow: 'Documents', title: 'Documents required', subtitle: 'Keep these ready before you start.', items: [{ icon: 'id', text: 'Identity proof' }, { icon: 'home', text: 'Address proof' }, { icon: 'cap', text: 'Certificates' }, { icon: 'photo', text: 'Photograph' }], columns: '4', numbered: true, noteTitle: '', noteText: '', cta: { enabled: false, title: '', text: '', buttons: [] } },
  },
  steps: {
    type: 'steps',
    label: 'Steps',
    description: 'The journey from application to result, as numbered steps with icons.',
    icon: 'flag',
    head: true,
    fields: [items('items', 'Steps', 'Step', 12, [icon(), t('title', 'Title', 120), md('text', 'Text', 300)]), ...note, inlineCta],
    style: plain,
    content: { eyebrow: 'Process', title: 'How to apply', subtitle: '', items: [{ icon: 'edit', title: 'Register', text: 'Create your account.' }, { icon: 'send', title: 'Apply', text: 'Fill in and submit the form.' }, { icon: 'search', title: 'Review', text: 'We check your application.' }, { icon: 'flag', title: 'Start', text: 'Selected candidates are informed.' }], noteTitle: '', noteText: '', cta: { enabled: true, title: 'Ready to take the first step?', text: 'It takes only a few minutes.', buttons: [applyBtn(), loginBtn()] } },
  },
  highlights: {
    type: 'highlights',
    label: 'Highlights panel',
    description: 'A bold (dark by default) band with a lead text on one side and a grid of highlights on the other.',
    icon: 'zap',
    head: true,
    fields: [md('lead', 'Lead text', 1000), items('items', 'Highlights', 'Highlight', 12, [icon(), md('label', 'Text', 120)]), ...note, buttons('buttons', 'Buttons', 2)],
    style: { ...plain, background: 'dark', align: 'left' },
    content: { eyebrow: 'Career support', title: 'Get ready for what comes next', subtitle: '', lead: 'What participants receive besides the programme itself.', items: [{ icon: 'file', label: 'Resume preparation' }, { icon: 'message', label: 'Mock interviews' }, { icon: 'mic', label: 'Communication skills' }, { icon: 'briefcase', label: 'Placement assistance' }], noteTitle: '', noteText: '', buttons: [applyBtn()] },
  },
  faq: {
    type: 'faq',
    label: 'Questions and answers',
    description: 'Frequently asked questions that open one by one.',
    icon: 'message',
    head: true,
    fields: [items('items', 'Questions', 'Question', 40, [t('question', 'Question', 300), md('answer', 'Answer', 3000)])],
    style: soft,
    content: { eyebrow: 'FAQs', title: 'Frequently asked questions', subtitle: '', items: [{ question: 'Who can apply?', answer: 'Describe who is eligible.' }, { question: 'Is there a fee?', answer: 'Say whether it is free.' }] },
  },
  cta: {
    type: 'cta',
    label: 'Call to action banner',
    description: 'A large closing banner with a heading, text, short points and buttons.',
    icon: 'send',
    head: false,
    fields: [t('title', 'Heading', 160), md('text', 'Text', 600), strings('points', 'Short points', 6, 60), buttons('buttons', 'Buttons', 2)],
    style: { ...plain, padding: 'md' },
    content: { title: 'Your journey starts here!', text: 'Take the next step today.', points: ['Free of cost', 'Certificate'], buttons: [applyBtn(), btn('Login', 'login', 'light')] },
  },
  richText: {
    type: 'richText',
    label: 'Text and picture',
    description: 'Formatted text from the text editor (headings, lists, tables, pictures, links) with an optional picture beside or above it.',
    icon: 'edit',
    head: true,
    fields: [md('body', 'Text', 8000), image(), select('imagePosition', 'Picture position', [['right', 'Right'], ['left', 'Left'], ['top', 'Above'], ['bottom', 'Below']]), buttons('buttons', 'Buttons', 2)],
    style: { ...plain, align: 'left' },
    content: { eyebrow: '', title: 'A heading', subtitle: '', body: 'Write anything here.', image: null, imagePosition: 'right', buttons: [] },
  },
  gallery: {
    type: 'gallery',
    label: 'Picture gallery',
    description: 'A grid of pictures with captions.',
    icon: 'photo',
    head: true,
    fields: [items('items', 'Pictures', 'Picture', 24, [image(), md('caption', 'Caption', 160)]), columns(['2', '3', '4'])],
    style: plain,
    content: { eyebrow: '', title: 'Gallery', subtitle: '', items: [], columns: '3' },
  },
  contact: {
    type: 'contact',
    label: 'Contact details',
    description: 'Ways to reach you: e-mail, phone, address, office hours, each with an optional link.',
    icon: 'phone',
    head: true,
    fields: [items('items', 'Contact lines', 'Line', 8, [icon(), t('label', 'Label', 60), t('value', 'Value', 300), t('link', 'Link (https://, mailto: or tel:)', 300)]), buttons('buttons', 'Buttons', 2)],
    style: soft,
    content: { eyebrow: 'Contact', title: 'Get in touch', subtitle: '', items: [{ icon: 'mail', label: 'E-mail', value: 'info@example.com', link: 'mailto:info@example.com' }, { icon: 'phone', label: 'Phone', value: '+91 00000 00000', link: '' }], buttons: [] },
  },
  notices: {
    type: 'notices',
    label: 'Latest updates',
    description: 'Dated notices and announcements, newest first, each with an optional PDF or link.',
    icon: 'flag',
    head: true,
    fields: [
      items('items', 'Notices', 'Notice', 30, [date(), t('badge', 'Badge (e.g. NEW)', 20), t('title', 'Title', 160), md('text', 'Text', 1000), doc('document', 'Attachment (PDF)'), link(), t('linkLabel', 'Link text', 40)]),
      { key: 'limit', label: 'Show the latest', kind: 'number', min: 1, max: 30 },
    ],
    style: plain,
    content: { eyebrow: 'Notices', title: 'Latest updates', subtitle: '', items: [{ date: '', badge: 'NEW', title: 'Applications are open', text: 'Read the guidelines before you apply.', document: null, link: '', linkLabel: '' }], limit: 6 },
  },
  downloads: {
    type: 'downloads',
    label: 'Downloads',
    description: 'Brochures, guidelines and forms to download as PDF.',
    icon: 'file',
    head: true,
    fields: [items('items', 'Files', 'File', 20, [icon(), t('title', 'Title', 160), md('text', 'Description', 300), doc(), t('buttonLabel', 'Button text', 40)]), columns(['2', '3', '4'])],
    style: soft,
    content: { eyebrow: 'Downloads', title: 'Documents to download', subtitle: '', items: [{ icon: 'file', title: 'Programme brochure', text: 'Everything about the programme in one PDF.', document: null, buttonLabel: 'Download' }], columns: '3' },
  },
  testimonials: {
    type: 'testimonials',
    label: 'Testimonials',
    description: 'What participants and partners say: quotes with name, role and photo.',
    icon: 'message',
    head: true,
    fields: [items('items', 'Quotes', 'Quote', 12, [md('quote', 'Quote', 800), t('name', 'Name', 80), t('role', 'Role or batch', 120), image('photo', 'Photo')]), columns(['1', '2', '3'])],
    style: soft,
    content: { eyebrow: 'Stories', title: 'What our participants say', subtitle: '', items: [{ quote: 'The programme gave me practical skills and the confidence to apply for jobs.', name: 'Participant name', role: 'Batch 2025', photo: null }], columns: '3' },
  },
  logos: {
    type: 'logos',
    label: 'Logo strip',
    description: 'Partners, sponsors, recruiters or accreditations as a row of logos.',
    icon: 'award',
    head: true,
    fields: [items('items', 'Logos', 'Logo', 24, [image('image', 'Logo'), t('name', 'Name', 80), link()]), toggle('grayscale', 'Show in grey until pointed at'), select('size', 'Logo size', [['sm', 'Small'], ['md', 'Medium'], ['lg', 'Large']])],
    style: plain,
    content: { eyebrow: 'Partners', title: 'Supported by', subtitle: '', items: [], grayscale: true, size: 'md' },
  },
  video: {
    type: 'video',
    label: 'Video',
    description: 'A YouTube or Vimeo video, loaded only when the visitor presses play, with optional text beside it.',
    icon: 'monitor',
    head: true,
    fields: [{ key: 'url', label: 'Video address (YouTube or Vimeo)', kind: 'video' }, md('caption', 'Caption', 200), md('body', 'Text beside the video', 2000), select('layout', 'Layout', [['center', 'Video only, centred'], ['left', 'Video left, text right'], ['right', 'Text left, video right']])],
    style: plain,
    content: { eyebrow: 'Watch', title: 'See how it works', subtitle: '', url: '', caption: '', body: '', layout: 'center' },
  },
  countdown: {
    type: 'countdown',
    label: 'Deadline countdown',
    description: 'Days, hours and minutes until a form opens or closes, taken from the form’s own schedule.',
    icon: 'clock',
    head: true,
    fields: [formField(), select('target', 'Count down to', [['closes', 'Closing time'], ['opens', 'Opening time']]), md('endedText', 'Text when the time has passed', 200), md('noDateText', 'Text when the form has no such time', 200), buttons('buttons', 'Buttons', 2)],
    style: { ...plain, background: 'brand', padding: 'md' },
    content: { eyebrow: 'Hurry up', title: 'Applications close in', subtitle: '', form: '', target: 'closes', endedText: 'Applications are closed.', noDateText: 'Applications are open.', buttons: [applyBtn(), btn('Login', 'login', 'light')] },
  },
  liveStats: {
    type: 'liveStats',
    label: 'Live numbers',
    description: 'Numbers that update by themselves: applications received, seats left, target, days left (counts only).',
    icon: 'trend',
    head: true,
    fields: [items('items', 'Numbers', 'Number', 6, [icon(), select('metric', 'Shows', LIVE_METRICS), formField(), t('label', 'Label', 60)]), md('note', 'Note', 200)],
    style: soft,
    content: { eyebrow: 'Live', title: 'Applications so far', subtitle: '', items: [{ icon: 'users', metric: 'submitted', form: '', label: 'Applications received' }, { icon: 'clock', metric: 'daysLeft', form: '', label: 'Days left to apply' }], note: '' },
  },
  customContent: {
    type: 'customContent',
    label: 'Custom content',
    description: 'A section designed freely in the text editor: headings, coloured and sized text, lists, tables, pictures, quotes and links, in one or two columns.',
    icon: 'layers',
    head: true,
    fields: [
      md('body', 'Content', 20000, undefined, 'full'),
      select('layout', 'Columns', [['one', 'One column'], ['two', 'Two equal columns'], ['wide-left', 'Wide left, narrow right'], ['wide-right', 'Narrow left, wide right']]),
      md('body2', 'Second column (when there are two)', 10000, undefined, 'full'),
      buttons('buttons', 'Buttons', 3),
    ],
    style: { ...plain, align: 'left' },
    content: {
      eyebrow: '',
      title: 'A section of your own',
      subtitle: '',
      body: '<h3>Your heading</h3><p>Write <strong>anything</strong> here with the text editor: headings, <span style="color:#b5551c">coloured</span> text, lists, tables, pictures and links.</p><ul><li>First point</li><li>Second point</li></ul>',
      layout: 'one',
      body2: '',
      buttons: [],
    },
  },
};

export const HEAD_FIELDS: SiteField[] = [t('eyebrow', 'Small heading above the title', 60), t('title', 'Title', 200), md('subtitle', 'Subtitle', 600)];
export const fieldsOf = (type: SectionType): SiteField[] => (SECTION_SPECS[type].head ? [...HEAD_FIELDS, ...SECTION_SPECS[type].fields] : SECTION_SPECS[type].fields);

/* --------------------------------------------------------------------------------------------------- defaults */

const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
export const SITE_LIMITS = { sections: 30, bytes: 900_000 };

/* Sections that are not destinations of the menu when they are added (they can still be put in it). */
const NOT_IN_MENU: SectionType[] = ['countdown', 'liveStats', 'logos', 'video', 'testimonials', 'cta', 'customContent'];

/* A new section of a type with its sample content, an unused id and anchor. */
export function newSection(type: SectionType, taken: { ids: string[]; anchors: string[] }, content?: Record<string, unknown>): SiteSection {
  const spec = SECTION_SPECS[type];
  let n = 1;
  const base = type.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
  while (taken.ids.includes(`${base}-${n}`) || taken.anchors.includes(n === 1 ? base : `${base}-${n}`)) n++;
  const c = content ?? clone(spec.content);
  return { id: `${base}-${n}`, type, enabled: true, anchor: n === 1 ? base : `${base}-${n}`, nav: { show: spec.head && !NOT_IN_MENU.includes(type), label: typeof c.eyebrow === 'string' && c.eyebrow ? c.eyebrow : spec.label }, style: clone(spec.style), content: c };
}

export const DEFAULT_THEME: SiteTheme = {
  primary: '#b5551c',
  accent: '#e88c2c',
  dark: '#5c2a0d',
  heading: '#3f1b06',
  text: '#3a2a1d',
  muted: '#6b5647',
  background: '#ffffff',
  soft: '#fef8f1',
  border: '#f0dcc6',
  headingFont: 'montserrat',
  bodyFont: 'montserrat',
  baseSize: 16,
  radius: 14,
  buttonShape: 'rounded',
  buttonUppercase: true,
  headerStyle: 'light',
};

/* The starting website of a project: the structure of a complete programme page, with texts to replace. */
export function defaultSite(projectName: string, template: 'programme' | 'blank' = 'programme'): SiteConfig {
  const name = projectName.slice(0, 100);
  const taken = { ids: [] as string[], anchors: [] as string[] };
  const add = (type: SectionType, patch: Record<string, unknown> = {}, anchor?: string, navLabel?: string): SiteSection => {
    const s = newSection(type, taken, { ...clone(SECTION_SPECS[type].content), ...patch });
    if (anchor) s.anchor = anchor;
    if (navLabel) s.nav.label = navLabel;
    taken.ids.push(s.id);
    taken.anchors.push(s.anchor);
    return s;
  };
  const hero = add('hero', { badgeTag: 'OPEN', badgeText: 'Applications are now open', titleLine1: name.toUpperCase(), titleLine2: 'APPLY ONLINE', tagline: 'Learn, grow and take the next step in your career.', body: `Welcome to **${name}**. Read about the programme below, check the eligibility and documents, then register and apply online.`, note: 'Registration, document upload and application tracking happen online.' }, 'home', 'Home');
  hero.nav.show = true;
  const sections =
    template === 'blank'
      ? [hero]
      : [
          hero,
          add('about', { title: `About ${name}` }, 'about', 'About'),
          add('cards', {}, 'programmes', 'Programmes'),
          add('facts', {}, 'structure', 'Structure'),
          add('features', {}, 'benefits', 'Benefits'),
          add('checklist', {}, 'eligibility', 'Eligibility'),
          add('iconList', {}, 'documents', 'Documents'),
          add('steps', {}, 'journey', 'How to apply'),
          add('highlights', {}, 'support', 'Support'),
          add('faq', {}, 'faqs', 'FAQs'),
          add('cta', {}, 'get-started'),
        ];
  for (const s of sections) if (['highlights', 'facts', 'cta'].includes(s.type)) s.nav.show = false;
  return {
    version: 1,
    theme: clone(DEFAULT_THEME),
    seo: { title: name, description: `${name}: programme details, eligibility and online application.`, favicon: null },
    header: { logo: null, titleLine1: name.toUpperCase(), titleLine2: 'APPLY ONLINE', showTitle: true, showNav: true, sticky: true, buttons: [btn('Register', 'register'), loginBtn()], mobileBar: true },
    sections,
    footer: {
      enabled: true,
      description: `${name}: everything about the programme and the online application in one place.`,
      showQuickLinks: true,
      quickLinksTitle: 'Quick links',
      showContact: true,
      contactTitle: 'Contact',
      email: '',
      phone: '',
      address: '',
      ctaTitle: 'Applicant portal',
      ctaText: 'Register, upload your documents and track your application online.',
      buttons: [btn('Register', 'register'), btn('Login', 'login', 'light')],
      copyright: `${name}. All rights reserved.`,
      note: '',
    },
    backToTop: true,
  };
}

/* ------------------------------------------------------------------------------------------------- validation */

export interface SiteIssue {
  path: string;
  message: string;
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const HEX = /^#[0-9a-fA-F]{6}$/;
const ANCHOR = /^[a-z][a-z0-9-]{0,39}$/;
const SLUG = /^[a-z0-9-]{1,60}$/;
const ASSET = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/* A YouTube or Vimeo address → the provider and the video's id (null for anything else). */
export function videoOf(url: string): { provider: 'youtube' | 'vimeo'; id: string } | null {
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  const host = u.hostname.replace(/^(www|m)\./, '');
  const yt = /^[A-Za-z0-9_-]{11}$/;
  if (host === 'youtu.be') {
    const id = u.pathname.slice(1).split('/')[0] ?? '';
    return yt.test(id) ? { provider: 'youtube', id } : null;
  }
  if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    const v = u.searchParams.get('v');
    if (v && yt.test(v)) return { provider: 'youtube', id: v };
    const m = /^\/(?:embed|shorts|live)\/([A-Za-z0-9_-]{11})/.exec(u.pathname);
    return m ? { provider: 'youtube', id: m[1]! } : null;
  }
  if (host === 'vimeo.com' || host === 'player.vimeo.com') {
    const m = /^\/(?:video\/)?(\d{6,12})(?:\/|$)/.exec(u.pathname);
    return m ? { provider: 'vimeo', id: m[1]! } : null;
  }
  return null;
}

/* Whether something scheduled is shown at `now`. */
export function inSchedule(s: SiteSchedule | undefined, now: Date = new Date()): boolean {
  if (!s) return true;
  const t = now.getTime();
  if (s.from && Date.parse(s.from) > t) return false;
  if (s.until && Date.parse(s.until) <= t) return false;
  return true;
}

/* What visitors see at `now`: sections and the announcement outside their schedule are left out. */
export function visibleSite(site: SiteConfig, now: Date = new Date()): SiteConfig {
  return {
    ...site,
    sections: site.sections.filter((s) => inSchedule(s.schedule, now)),
    ...(site.announcement ? { announcement: { ...site.announcement, enabled: site.announcement.enabled && inSchedule(site.announcement.schedule, now) } } : {}),
  };
}

/* The forms (public paths; '' = the default form) whose live numbers a website shows. */
export function liveForms(site: SiteConfig): string[] {
  const out = new Set<string>();
  for (const s of site.sections)
    if (s.type === 'liveStats' && s.enabled) for (const i of Array.isArray(s.content.items) ? (s.content.items as { form?: unknown }[]) : []) out.add(typeof i.form === 'string' ? i.form : '');
  return [...out];
}

/*
 * The rich texts outside the sections' catalogue: the footer's texts (each with its most characters of text, all with
 * the same editor) and the announcement bar.
 */
export const FOOTER_RICH_TEXTS = { description: 600, address: 300, ctaText: 300, note: 300 } as const;
export type FooterRichText = keyof typeof FOOTER_RICH_TEXTS;
const FOOTER_RICH_KEYS = Object.keys(FOOTER_RICH_TEXTS) as FooterRichText[];
export const FOOTER_TEXT_LEVEL: RichLevel = 'short';
export const ANNOUNCEMENT_LEVEL: RichLevel = 'line';

/* Every picture and document a website refers to (to check that each is a file of the project). */
export function siteAssets(site: SiteConfig): { images: string[]; documents: string[] } {
  const images = new Set<string>();
  const documents = new Set<string>();
  const walk = (fields: SiteField[], v: unknown) => {
    if (!isObj(v)) return;
    for (const f of fields) {
      const x = v[f.key];
      if (f.kind === 'image' && typeof x === 'string') images.add(x);
      else if (f.kind === 'rich' && typeof x === 'string') richImageIds(x).forEach((id) => images.add(id));
      else if (f.kind === 'document' && typeof x === 'string') documents.add(x);
      else if (f.kind === 'group') walk(f.fields, x);
      else if (f.kind === 'items' && Array.isArray(x)) x.forEach((i) => walk(f.fields, i));
    }
  };
  for (const s of site.sections) {
    if (SECTION_SPECS[s.type]) walk(fieldsOf(s.type), s.content);
    if (s.style.backgroundImage) images.add(s.style.backgroundImage);
  }
  if (site.header.logo) images.add(site.header.logo);
  if (site.seo.favicon) images.add(site.seo.favicon);
  for (const v of [...FOOTER_RICH_KEYS.map((k) => site.footer[k]), site.announcement?.text]) if (typeof v === 'string') richImageIds(v).forEach((id) => images.add(id));
  return { images: [...images], documents: [...documents] };
}

/*
 * A copy of a website with every rich text passed through `fn` (the server cleans them with it before storing). The
 * website must have passed checkSite() first.
 */
export function mapRichTexts(site: SiteConfig, fn: (html: string) => string): SiteConfig {
  const out = JSON.parse(JSON.stringify(site)) as SiteConfig;
  const walk = (fields: SiteField[], v: unknown) => {
    if (!isObj(v)) return;
    for (const f of fields) {
      const x = v[f.key];
      if (f.kind === 'rich' && typeof x === 'string') v[f.key] = fn(x);
      else if (f.kind === 'group') walk(f.fields, x);
      else if (f.kind === 'items' && Array.isArray(x)) x.forEach((i) => walk(f.fields, i));
    }
  };
  for (const s of out.sections) if (SECTION_SPECS[s.type]) walk(fieldsOf(s.type), s.content);
  for (const k of FOOTER_RICH_KEYS) if (typeof out.footer[k] === 'string') out.footer[k] = fn(out.footer[k]);
  if (out.announcement && typeof out.announcement.text === 'string') out.announcement.text = fn(out.announcement.text);
  return out;
}

/*
 * Checks a website completely: shape, types, lengths, list sizes, colours, fonts, icons, links, anchors. Unknown keys are
 * refused, so nothing but what the catalogue describes can ever be stored or rendered.
 */
export function checkSite(input: unknown): SiteIssue[] {
  const issues: SiteIssue[] = [];
  const bad = (path: string, message: string) => {
    if (issues.length < 50) issues.push({ path, message });
  };
  const keys = (path: string, v: Record<string, unknown>, allowed: string[]) => {
    for (const k of Object.keys(v)) if (!allowed.includes(k)) bad(`${path}.${k}`, 'Unknown setting');
  };
  const str = (path: string, v: unknown, max: number, required = false) => {
    if (v === undefined || v === null) {
      if (required) bad(path, 'Required');
      return;
    }
    if (typeof v !== 'string') return bad(path, 'Must be text');
    if (v.length > max) bad(path, `At most ${max} characters`);
    if (required && !v.trim()) bad(path, 'Required');
  };
  /* A rich text: `max` characters of text; editor HTML may add markup up to richHtmlMax(). */
  const rich = (path: string, v: unknown, max: number, required = false) => {
    if (v === undefined || v === null) {
      if (required) bad(path, 'Required');
      return;
    }
    if (typeof v !== 'string') return bad(path, 'Must be text');
    if (!isRichHtml(v)) return str(path, v, max, required);
    if (v.length > richHtmlMax(max)) return bad(path, 'This text has too much formatting; simplify it');
    const plain = richPlainText(v);
    if (plain.length > max) bad(path, `At most ${max} characters of text`);
    if (required && !plain.trim() && !/<img\b/i.test(v)) bad(path, 'Required');
  };
  const oneOf = (path: string, v: unknown, list: readonly string[], optional = false) => {
    if ((v === undefined || v === null) && optional) return;
    if (typeof v !== 'string' || !list.includes(v)) bad(path, `Must be one of: ${list.join(', ')}`);
  };
  const colour = (path: string, v: unknown, optional = true) => {
    if ((v === undefined || v === null || v === '') && optional) return;
    if (typeof v !== 'string' || !HEX.test(v)) bad(path, 'Must be a colour like #b5551c');
  };
  const bool = (path: string, v: unknown, optional = true) => {
    if (v === undefined && optional) return;
    if (typeof v !== 'boolean') bad(path, 'Must be on or off');
  };
  const num = (path: string, v: unknown, min: number, max: number, optional = true) => {
    if (v === undefined && optional) return;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) bad(path, `Must be a number from ${min} to ${max}`);
  };
  const asset = (path: string, v: unknown) => {
    if (v === undefined || v === null) return;
    if (typeof v !== 'string' || !ASSET.test(v)) bad(path, 'Unknown picture');
  };
  const textStyle = (path: string, v: unknown) => {
    if (v === undefined) return;
    if (!isObj(v)) return bad(path, 'Must be a text style');
    keys(path, v, ['color', 'size', 'weight', 'font', 'italic', 'uppercase']);
    colour(`${path}.color`, v.color);
    oneOf(`${path}.size`, v.size, TEXT_SIZES, true);
    oneOf(`${path}.weight`, v.weight, FONT_WEIGHTS, true);
    oneOf(`${path}.font`, v.font, SITE_FONTS, true);
    bool(`${path}.italic`, v.italic);
    bool(`${path}.uppercase`, v.uppercase);
  };
  const when = (path: string, v: unknown) => {
    if (v === undefined) return;
    if (!isObj(v)) return bad(path, 'Must be a schedule');
    keys(path, v, ['from', 'until']);
    for (const k of ['from', 'until']) {
      const t = v[k];
      if (t === undefined || t === null || t === '') continue;
      if (typeof t !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(t) || Number.isNaN(Date.parse(t))) bad(`${path}.${k}`, 'Must be a date and time');
    }
    if (typeof v.from === 'string' && typeof v.until === 'string' && v.from && v.until && Date.parse(v.from) >= Date.parse(v.until)) bad(`${path}.until`, 'Must be after the start');
  };
  const button = (path: string, v: unknown) => {
    if (!isObj(v)) return bad(path, 'Must be a button');
    keys(path, v, ['label', 'action', 'form', 'section', 'url', 'variant']);
    str(`${path}.label`, v.label, 60, true);
    oneOf(`${path}.action`, v.action, BUTTON_ACTIONS);
    oneOf(`${path}.variant`, v.variant, BUTTON_VARIANTS);
    if (v.form !== undefined && v.form !== null && v.form !== '' && (typeof v.form !== 'string' || !SLUG.test(v.form))) bad(`${path}.form`, 'Unknown form');
    if (v.action === 'section' && (typeof v.section !== 'string' || !ANCHOR.test(v.section))) bad(`${path}.section`, 'Choose a section');
    if (v.action === 'url' && (typeof v.url !== 'string' || !safeLink(v.url))) bad(`${path}.url`, 'Use an https://, mailto: or tel: address');
  };
  const list = (path: string, v: unknown, max: number, each: (p: string, x: unknown) => void) => {
    if (v === undefined) return;
    if (!Array.isArray(v)) return bad(path, 'Must be a list');
    if (v.length > max) bad(path, `At most ${max} entries`);
    v.slice(0, max).forEach((x, i) => each(`${path}.${i}`, x));
  };
  const fields = (path: string, specs: SiteField[], v: unknown) => {
    if (!isObj(v)) return bad(path, 'Must be a group of settings');
    keys(
      path,
      v,
      specs.map((f) => f.key),
    );
    for (const f of specs) {
      const p = `${path}.${f.key}`;
      const x = v[f.key];
      switch (f.kind) {
        case 'text':
          str(p, x, f.max);
          break;
        case 'rich':
          rich(p, x, f.max);
          break;
        case 'icon':
          oneOf(p, x, SITE_ICONS, true);
          break;
        case 'image':
          asset(p, x);
          break;
        case 'toggle':
          bool(p, x);
          break;
        case 'number':
          num(p, x, f.min, f.max);
          break;
        case 'select':
          oneOf(
            p,
            x,
            f.options.map((o) => o[0]),
            true,
          );
          break;
        case 'strings':
          list(p, x, f.max, (q, s) => str(q, s, f.itemMax, true));
          break;
        case 'buttons':
          list(p, x, f.max, button);
          break;
        case 'items':
          list(p, x, f.max, (q, i) => fields(q, f.fields, i));
          break;
        case 'group':
          if (x !== undefined) fields(p, f.fields, x);
          break;
        case 'document':
          asset(p, x);
          break;
        case 'date':
          if (x !== undefined && x !== null && x !== '' && (typeof x !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(x) || Number.isNaN(Date.parse(x)))) bad(p, 'Must be a date');
          break;
        case 'form':
          if (x !== undefined && x !== null && x !== '' && (typeof x !== 'string' || !SLUG.test(x))) bad(p, 'Unknown form');
          break;
        case 'link':
          if (x !== undefined && x !== null && x !== '' && (typeof x !== 'string' || x.length > 500 || !safeLink(x))) bad(p, 'Use an https://, mailto: or tel: address');
          break;
        case 'video':
          if (x !== undefined && x !== null && x !== '' && (typeof x !== 'string' || x.length > 300 || !videoOf(x))) bad(p, 'Use a YouTube or Vimeo address');
          break;
      }
    }
  };

  if (!isObj(input)) return [{ path: 'site', message: 'Must be a website' }];
  const s = input;
  keys('site', s, ['version', 'theme', 'editor', 'seo', 'announcement', 'header', 'sections', 'footer', 'backToTop']);
  if (s.editor !== undefined) {
    if (!isObj(s.editor)) bad('editor', 'Must be editor settings');
    else {
      keys('editor', s.editor, ['tools']);
      const tools = s.editor.tools;
      if (!Array.isArray(tools)) bad('editor.tools', 'Must be a list');
      else {
        if (tools.length > EDITOR_TOOL_IDS.length || new Set(tools).size !== tools.length) bad('editor.tools', 'Each tool at most once');
        tools.forEach((t, i) => {
          if (typeof t !== 'string' || !(EDITOR_TOOL_IDS as readonly string[]).includes(t)) bad(`editor.tools.${i}`, `Must be one of: ${EDITOR_TOOL_IDS.join(', ')}`);
        });
      }
    }
  }
  if (s.announcement !== undefined) {
    if (!isObj(s.announcement)) bad('announcement', 'Must be an announcement');
    else {
      const a = s.announcement;
      keys('announcement', a, ['enabled', 'text', 'buttons', 'background', 'color', 'dismissible', 'schedule']);
      bool('announcement.enabled', a.enabled, false);
      rich('announcement.text', a.text, 300, a.enabled === true);
      list('announcement.buttons', a.buttons, 1, button);
      colour('announcement.background', a.background);
      colour('announcement.color', a.color);
      bool('announcement.dismissible', a.dismissible, false);
      when('announcement.schedule', a.schedule);
    }
  }
  if (s.version !== 1) bad('site.version', 'Unsupported version');
  bool('site.backToTop', s.backToTop, false);

  if (!isObj(s.theme)) bad('theme', 'Required');
  else {
    const th = s.theme;
    keys('theme', th, ['primary', 'accent', 'dark', 'heading', 'text', 'muted', 'background', 'soft', 'border', 'headingFont', 'bodyFont', 'baseSize', 'radius', 'buttonShape', 'buttonUppercase', 'headerStyle']);
    for (const k of ['primary', 'accent', 'dark', 'heading', 'text', 'muted', 'background', 'soft', 'border']) colour(`theme.${k}`, th[k], false);
    oneOf('theme.headingFont', th.headingFont, SITE_FONTS);
    oneOf('theme.bodyFont', th.bodyFont, SITE_FONTS);
    num('theme.baseSize', th.baseSize, 13, 20, false);
    num('theme.radius', th.radius, 0, 28, false);
    oneOf('theme.buttonShape', th.buttonShape, ['rounded', 'pill', 'square']);
    bool('theme.buttonUppercase', th.buttonUppercase, false);
    oneOf('theme.headerStyle', th.headerStyle, ['light', 'dark', 'brand']);
  }

  if (!isObj(s.seo)) bad('seo', 'Required');
  else {
    keys('seo', s.seo, ['title', 'description', 'favicon']);
    str('seo.title', s.seo.title, 120, true);
    str('seo.description', s.seo.description, 300);
    asset('seo.favicon', s.seo.favicon);
  }

  if (!isObj(s.header)) bad('header', 'Required');
  else {
    const h = s.header;
    keys('header', h, ['logo', 'titleLine1', 'titleLine2', 'showTitle', 'showNav', 'sticky', 'buttons', 'mobileBar']);
    asset('header.logo', h.logo);
    str('header.titleLine1', h.titleLine1, 80);
    str('header.titleLine2', h.titleLine2, 80);
    for (const k of ['showTitle', 'showNav', 'sticky', 'mobileBar']) bool(`header.${k}`, h[k], false);
    list('header.buttons', h.buttons, 2, button);
  }

  if (!isObj(s.footer)) bad('footer', 'Required');
  else {
    const f = s.footer;
    keys('footer', f, ['enabled', 'description', 'showQuickLinks', 'quickLinksTitle', 'showContact', 'contactTitle', 'email', 'phone', 'address', 'ctaTitle', 'ctaText', 'buttons', 'copyright', 'note']);
    for (const k of ['enabled', 'showQuickLinks', 'showContact']) bool(`footer.${k}`, f[k], false);
    for (const k of FOOTER_RICH_KEYS) rich(`footer.${k}`, f[k], FOOTER_RICH_TEXTS[k]);
    for (const k of ['quickLinksTitle', 'contactTitle', 'ctaTitle']) str(`footer.${k}`, f[k], 60);
    str('footer.email', f.email, 254);
    str('footer.phone', f.phone, 40);
    str('footer.copyright', f.copyright, 200);
    list('footer.buttons', f.buttons, 2, button);
  }

  if (!Array.isArray(s.sections)) bad('sections', 'Required');
  else {
    if (s.sections.length > SITE_LIMITS.sections) bad('sections', `At most ${SITE_LIMITS.sections} sections`);
    const ids = new Set<string>();
    const anchors = new Set<string>();
    s.sections.slice(0, SITE_LIMITS.sections).forEach((sec, i) => {
      const p = `sections.${i}`;
      if (!isObj(sec)) return bad(p, 'Must be a section');
      keys(p, sec, ['id', 'type', 'enabled', 'anchor', 'nav', 'style', 'content', 'schedule']);
      when(`${p}.schedule`, sec.schedule);
      if (typeof sec.id !== 'string' || !ANCHOR.test(sec.id)) bad(`${p}.id`, 'Invalid id');
      else if (ids.has(sec.id)) bad(`${p}.id`, 'Duplicate id');
      else ids.add(sec.id);
      if (typeof sec.anchor !== 'string' || !ANCHOR.test(sec.anchor)) bad(`${p}.anchor`, 'Use 1–40 lower-case letters, digits or hyphens, starting with a letter');
      else if (anchors.has(sec.anchor)) bad(`${p}.anchor`, 'Another section has this address');
      else anchors.add(sec.anchor);
      bool(`${p}.enabled`, sec.enabled, false);
      if (!isObj(sec.nav)) bad(`${p}.nav`, 'Required');
      else {
        keys(`${p}.nav`, sec.nav, ['show', 'label']);
        bool(`${p}.nav.show`, sec.nav.show, false);
        str(`${p}.nav.label`, sec.nav.label, 40);
      }
      if (!isObj(sec.style)) bad(`${p}.style`, 'Required');
      else {
        const st = sec.style;
        keys(`${p}.style`, st, ['background', 'backgroundColor', 'backgroundImage', 'overlay', 'textColor', 'eyebrow', 'title', 'body', 'align', 'padding', 'width']);
        oneOf(`${p}.style.background`, st.background, BACKGROUNDS);
        colour(`${p}.style.backgroundColor`, st.backgroundColor);
        asset(`${p}.style.backgroundImage`, st.backgroundImage);
        num(`${p}.style.overlay`, st.overlay, 0, 90);
        colour(`${p}.style.textColor`, st.textColor);
        textStyle(`${p}.style.eyebrow`, st.eyebrow);
        textStyle(`${p}.style.title`, st.title);
        textStyle(`${p}.style.body`, st.body);
        oneOf(`${p}.style.align`, st.align, ['left', 'center'], true);
        oneOf(`${p}.style.padding`, st.padding, ['sm', 'md', 'lg', 'xl'], true);
        oneOf(`${p}.style.width`, st.width, ['narrow', 'normal', 'wide'], true);
      }
      if (typeof sec.type !== 'string' || !(SECTION_TYPES as readonly string[]).includes(sec.type)) return bad(`${p}.type`, 'Unknown section type');
      fields(`${p}.content`, fieldsOf(sec.type as SectionType), sec.content);
    });
    /* Buttons that lead to a section must lead to one that exists. */
    const walkButtons = (path: string, v: unknown) => {
      if (Array.isArray(v)) v.forEach((x, i) => walkButtons(`${path}.${i}`, x));
      else if (isObj(v)) {
        if (v.action === 'section' && typeof v.section === 'string' && typeof v.label === 'string' && !anchors.has(v.section)) bad(`${path}.section`, `No section has the address "${v.section}"`);
        for (const [k, x] of Object.entries(v)) if (typeof x === 'object') walkButtons(`${path}.${k}`, x);
      }
    };
    walkButtons('header', s.header);
    walkButtons('footer', s.footer);
    walkButtons('announcement', s.announcement);
    s.sections.forEach((sec, i) => walkButtons(`sections.${i}`, sec));
  }
  return issues;
}
