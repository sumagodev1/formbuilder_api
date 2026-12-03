/*
 * The notification events and their variables. Templates may use only these variables ({{project.name}} …): anything else
 * is refused when the template is saved, and the values are HTML-escaped when it is rendered. Security e-mails (invitations,
 * password resets, verification codes) are not templates: their wording and links are fixed by the server.
 */
export const EVENTS = ['WELCOME', 'DRAFT_REMINDER', 'SUBMITTED', 'FORM_OPENING', 'FORM_CLOSING', 'STATUS_CHANGED', 'USER_INVITATION', 'PASSWORD_RESET'] as const;
/* Security e-mails: only their wording is configurable; the server adds the one-time link or code, and recipients are fixed. */
export const SECURITY_EVENTS: readonly string[] = ['USER_INVITATION', 'PASSWORD_RESET'];
export type NotificationEvent = (typeof EVENTS)[number];

export const VARIABLES: Record<string, string> = {
  'project.name': 'Name of the project',
  'form.name': 'Name of the form',
  'form.link': 'Public address of the form',
  'form.opensAt': 'When the form opens (form time zone)',
  'form.closesAt': 'When the form closes (form time zone)',
  'candidate.name': 'Name of the candidate (when known)',
  'candidate.email': 'E-mail of the candidate (when known)',
  'application.number': 'Application number (after submission)',
  'application.status': 'Review status of the application',
  'application.submittedAt': 'When the application was submitted',
  'application.progress': 'Completion of the draft, in percent',
  'member.name': 'Name of the invited member (invitations)',
};

export const EVENT_INFO: Record<NotificationEvent, { label: string; when: string }> = {
  WELCOME: { label: 'Welcome', when: 'A candidate registers or verifies their e-mail / mobile number' },
  DRAFT_REMINDER: { label: 'Incomplete form reminder', when: 'A draft has had no activity for 48 hours (once per draft)' },
  SUBMITTED: { label: 'Final submission', when: 'An application is submitted' },
  FORM_OPENING: { label: 'Form opening', when: 'A scheduled form opens (once)' },
  FORM_CLOSING: { label: 'Form closing reminder', when: '24 hours before a form closes, to candidates with a draft (once)' },
  STATUS_CHANGED: { label: 'Application status change', when: "An application's review status changes" },
  USER_INVITATION: { label: 'Member invitation', when: 'A member is invited to the project (the secure link is added by the platform)' },
  PASSWORD_RESET: { label: 'Candidate password reset', when: 'A candidate asks to reset their password (the code is added by the platform)' },
};

export interface TemplateDefault {
  event: NotificationEvent;
  name: string;
  subject: string;
  body: string;
  enabled: boolean;
  recipients: { candidate: boolean; emails: string[]; roleIds: string[] };
}

const candidate = { candidate: true, emails: [], roleIds: [] };
export const DEFAULT_TEMPLATES: TemplateDefault[] = [
  {
    event: 'WELCOME',
    name: 'Welcome',
    subject: 'Welcome to {{project.name}}',
    body: 'Hello {{candidate.name}},\n\nThank you for registering for {{form.name}}. You can continue your application at any time:\n{{form.link}}',
    enabled: true,
    recipients: candidate,
  },
  {
    event: 'DRAFT_REMINDER',
    name: 'Incomplete form reminder',
    subject: 'Your application for {{form.name}} is not complete',
    body: 'Hello {{candidate.name}},\n\nYour application is {{application.progress}}% complete. Continue it here:\n{{form.link}}\n\nThe form closes on {{form.closesAt}}.',
    enabled: false,
    recipients: candidate,
  },
  {
    event: 'SUBMITTED',
    name: 'Submission receipt',
    subject: '{{form.name}}: application {{application.number}} received',
    body: 'Hello {{candidate.name}},\n\nWe have received your application {{application.number}} on {{application.submittedAt}}.\n\nThank you.',
    enabled: true,
    recipients: candidate,
  },
  {
    event: 'FORM_OPENING',
    name: 'Form opening',
    subject: '{{form.name}} is now open',
    body: '{{form.name}} of {{project.name}} is now open for applications:\n{{form.link}}',
    enabled: false,
    recipients: { candidate: false, emails: [], roleIds: [] },
  },
  {
    event: 'FORM_CLOSING',
    name: 'Form closing reminder',
    subject: '{{form.name}} closes soon',
    body: 'Hello {{candidate.name}},\n\n{{form.name}} closes on {{form.closesAt}}. Your application is {{application.progress}}% complete. Submit it here:\n{{form.link}}',
    enabled: false,
    recipients: candidate,
  },
  {
    event: 'STATUS_CHANGED',
    name: 'Status change',
    subject: '{{form.name}}: your application {{application.number}}',
    body: 'Hello {{candidate.name}},\n\nThe status of your application {{application.number}} is now: {{application.status}}.',
    enabled: false,
    recipients: candidate,
  },
  {
    event: 'USER_INVITATION',
    name: 'Member invitation',
    subject: 'Invitation to {{project.name}}',
    body: 'Hello {{member.name}},\n\nYou have been invited to manage {{project.name}}. Set your password with the link below (valid 72 hours, once).',
    enabled: true,
    recipients: { candidate: false, emails: [], roleIds: [] },
  },
  {
    event: 'PASSWORD_RESET',
    name: 'Candidate password reset',
    subject: '{{project.name}}: your password reset code',
    body: 'Hello,\n\nUse the code below to choose a new password. It is valid for a few minutes. If you did not ask for it, ignore this e-mail.',
    enabled: true,
    recipients: candidate,
  },
];

const VAR_RE = /\{\{\s*([a-zA-Z.]+)\s*\}\}/g;
export function unknownVariables(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(VAR_RE)) if (!(m[1]! in VARIABLES)) out.add(m[1]!);
  return [...out];
}

/* The text with its variables filled in: `escape` for HTML, identity for plain text. Unknown ones become empty. */
export const fill = (text: string, vars: Record<string, string>, escape: (s: string) => string = (s) => s) =>
  text.replace(VAR_RE, (_, name: string) => escape(vars[name] ?? ''));
