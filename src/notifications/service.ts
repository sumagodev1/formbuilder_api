import { config } from '../config';
import { one, rows, withSystem, type Db, type TxClient } from '../db/pool';
import { logger } from '../lib/logger';
import { escapeHtml, layout, sendMail, type Mail } from '../services/mailer';
import { expiredSql } from '../subscriptions/plans';
import { fill, type NotificationEvent } from './defaults';

/*
 * The outbox. An event writes one row per recipient into notification_logs in the transaction of the change that caused
 * it (UNIQUE (project_id, dedupe_key, recipient): the same event never goes twice to the same person, also when a job
 * runs again after a restart). A worker sends due rows with retries and back-off; every attempt is logged.
 */
export interface EventInput {
  projectId: string;
  formId: string | null;
  event: NotificationEvent;
  /* e.g. `SUBMITTED:<applicationId>` */
  dedupeKey: string;
  candidateEmail?: string | null;
  vars: Record<string, string>;
}

const BACKOFF_MINUTES = [1, 5, 30, 120, 720];
export const MAX_ATTEMPTS = BACKOFF_MINUTES.length + 1;

const paragraphs = (text: string) =>
  text
    .split(/\n{2,}/)
    .map((p) => `<p style="margin:0 0 12px">${p.split('\n').join('<br>')}</p>`)
    .join('');

/* The project's template for the event: the form's own, else the project-wide one. */
async function templateFor(db: Db, projectId: string, formId: string | null, event: NotificationEvent) {
  return one<{ id: string; subject: string; body: string; enabled: boolean; recipients: { candidate?: boolean; emails?: string[]; roleIds?: string[] } }>(
    `SELECT id, subject, body, enabled, recipients FROM notification_templates
     WHERE project_id = $1 AND event = $2 AND (form_id = $3 OR form_id IS NULL)
     ORDER BY form_id IS NULL LIMIT 1`,
    [projectId, event, formId],
    db,
  );
}

/* Writes the event's messages (in the caller's transaction) and wakes the sender after the commit. */
export async function notify(db: TxClient, e: EventInput): Promise<number> {
  const t = await templateFor(db, e.projectId, e.formId, e.event);
  if (!t || !t.enabled) return 0;
  const recipients = new Set<string>();
  if (t.recipients.candidate && e.candidateEmail) recipients.add(e.candidateEmail.toLowerCase());
  for (const m of t.recipients.emails ?? []) recipients.add(m.toLowerCase());
  if (t.recipients.roleIds?.length) {
    const staff = await rows<{ email: string }>(
      `SELECT DISTINCT u.email FROM membership_roles mr
       JOIN project_memberships m ON m.id = mr.membership_id AND m.status = 'ACTIVE'
       JOIN users u ON u.id = m.user_id AND u.status = 'ACTIVE'
       WHERE mr.project_id = $1 AND mr.role_id = ANY($2::uuid[])`,
      [e.projectId, t.recipients.roleIds],
      db,
    );
    staff.forEach((s) => recipients.add(s.email));
  }
  const project = await one<{ name: string; settings: { branding?: { primaryColor?: string } } }>(
    `SELECT name, settings FROM projects WHERE id = $1`,
    [e.projectId],
    db,
  );
  const subject = fill(t.subject, e.vars).replace(/[\r\n]+/g, ' ').slice(0, 300);
  const text = fill(t.body, e.vars);
  const html = layout(subject, paragraphs(fill(escapeHtml(t.body), e.vars, escapeHtml)), {
    name: project?.name ?? '',
    color: project?.settings?.branding?.primaryColor ?? null,
  });
  let n = 0;
  for (const to of recipients) {
    const r = await db.query(
      `INSERT INTO notification_logs (project_id, template_id, event, dedupe_key, recipient, subject, body_html, body_text)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (project_id, dedupe_key, recipient) DO NOTHING`,
      [e.projectId, t.id, e.event, e.dedupeKey.slice(0, 200), to, subject, html, text],
    );
    n += r.rowCount ?? 0;
  }
  if (n) db.afterCommit(() => void deliverDue().catch((err) => logger.error({ err }, 'notification delivery failed')));
  return n;
}

let running: Promise<number> | null = null;

/* Sends what is due (all projects; the bypass path, rows locked so two workers never send the same message). */
export function deliverDue(limit = 25): Promise<number> {
  running ??= (async () => {
    let sent = 0;
    try {
      for (let round = 0; round < 10; round++) {
        const batch = await withSystem(async (db) => {
          /* A deactivated or expired project sends nothing: its pending messages are skipped (kept in the log). */
          await db.query(
            `UPDATE notification_logs l SET status = 'SKIPPED', last_error = 'The project is not active'
             FROM projects p WHERE p.id = l.project_id AND l.status = 'PENDING'
               AND (p.status <> 'ACTIVE' OR ${expiredSql('p')})`,
          );
          const due = await rows<{ id: string; recipient: string; subject: string; body_html: string; body_text: string; attempts: number }>(
            `SELECT id, recipient, subject, body_html, body_text, attempts FROM notification_logs
             WHERE status = 'PENDING' AND next_attempt_at <= now()
             ORDER BY next_attempt_at LIMIT $1 FOR UPDATE SKIP LOCKED`,
            [limit],
            db,
          );
          for (const m of due) {
            try {
              await sendMail({ to: m.recipient, subject: m.subject, html: m.body_html, text: m.body_text });
              await db.query(`UPDATE notification_logs SET status = 'SENT', attempts = attempts + 1, sent_at = now(), last_error = NULL WHERE id = $1`, [m.id]);
              sent++;
            } catch (err) {
              const attempts = m.attempts + 1;
              const failed = attempts >= MAX_ATTEMPTS;
              await db.query(
                `UPDATE notification_logs SET attempts = $2, last_error = $3, status = $4,
                   next_attempt_at = now() + make_interval(mins => $5) WHERE id = $1`,
                [m.id, attempts, (err instanceof Error ? err.message : 'failed').slice(0, 500), failed ? 'FAILED' : 'PENDING', BACKOFF_MINUTES[Math.min(attempts - 1, BACKOFF_MINUTES.length - 1)]],
              );
            }
          }
          return due.length;
        });
        if (batch < limit) break;
      }
    } finally {
      running = null;
    }
    return sent;
  })();
  return running;
}

/*
 * A security e-mail (invitation, password reset) in the project's own wording when its template is enabled; the one-time
 * link or code is always appended by the server (never part of an editable template). null = use the platform wording.
 */
export async function securityMail(
  db: Db,
  projectId: string,
  event: 'USER_INVITATION' | 'PASSWORD_RESET',
  to: string,
  vars: Record<string, string>,
  action: { link?: string; linkLabel?: string; code?: string },
): Promise<Mail | null> {
  const t = await templateFor(db, projectId, null, event);
  if (!t?.enabled) return null;
  const project = await one<{ name: string; settings: { branding?: { primaryColor?: string } } }>(`SELECT name, settings FROM projects WHERE id = $1`, [projectId], db);
  const subject = fill(t.subject, vars).replace(/[\r\n]+/g, ' ').slice(0, 300);
  const color = project?.settings?.branding?.primaryColor ?? '#4f46e5';
  const extraHtml = action.link
    ? `<p style="margin:20px 0"><a href="${escapeHtml(action.link)}" style="background:${escapeHtml(color)};color:#ffffff;text-decoration:none;padding:11px 20px;border-radius:8px;display:inline-block;font-weight:600">${escapeHtml(action.linkLabel ?? 'Open')}</a></p><p style="font-size:13px;color:#6b7280">${escapeHtml(action.link)}</p>`
    : action.code
      ? `<p style="font-size:28px;font-weight:700;letter-spacing:6px">${escapeHtml(action.code)}</p>`
      : '';
  const html = layout(subject, paragraphs(fill(escapeHtml(t.body), vars, escapeHtml)) + extraHtml, { name: project?.name ?? '', color });
  const text = `${fill(t.body, vars)}\n\n${action.link ?? action.code ?? ''}\n`;
  return { to, subject, html, text };
}

export const formLink = (projectSlug: string, formSlug: string | null) =>
  `${config.appUrl}/${projectSlug}${formSlug ? `/${formSlug}` : ''}`;
