import { config } from '../config';
import { exclusively, rows, withSystem, withTenant } from '../db/pool';
import { utcToZoned } from '../lib/dates';
import { logger } from '../lib/logger';
import { runExports } from '../modules/exports';
import { deliverDue, formLink, notify } from '../notifications/service';
import { linkPending } from '../people/identity';
import { storage } from '../services/storage';
import { unexpiredSql } from '../subscriptions/plans';
import { remindSubscriptions } from '../subscriptions/reminders';

/*
 * Background jobs, idempotent and safe to run again after a restart or a missed run: every job finds its work from the
 * data (not from a schedule kept in memory) and marks what it did (reminder_sent_at, open_notified_at, close_notified_at,
 * the notification dedupe keys). One process at a time runs them (advisory lock). Form availability is never decided by
 * a job: it is computed at every read and write.
 */
const fmt = (d: Date | null, tz: string) => (d ? utcToZoned(d, tz).replace('T', ' ') : '');

interface FormInfo {
  id: string;
  project_id: string;
  name: string;
  slug: string;
  timezone: string;
  opens_at: Date | null;
  closes_at: Date | null;
  project_name: string;
  project_slug: string;
}

const vars = (f: FormInfo, x: { name?: string | null; email?: string | null; progress?: number } = {}) => ({
  'project.name': f.project_name,
  'form.name': f.name,
  'form.link': formLink(f.project_slug, f.slug),
  'form.opensAt': fmt(f.opens_at, f.timezone),
  'form.closesAt': fmt(f.closes_at, f.timezone),
  'candidate.name': x.name ?? '',
  'candidate.email': x.email ?? '',
  'application.number': '',
  'application.submittedAt': '',
  'application.status': '',
  'application.progress': x.progress !== undefined ? String(x.progress) : '',
});

/* The published forms of active projects (a function: whether projects expire is a setting). */
const openForms = () => `SELECT f.id, f.project_id, f.name, f.slug, f.timezone, f.opens_at, f.closes_at, p.name AS project_name, p.slug AS project_slug
  FROM forms f JOIN projects p ON p.id = f.project_id
  WHERE f.state = 'PUBLISHED' AND p.status = 'ACTIVE' AND ${unexpiredSql('p')}`;

export async function remindDrafts(): Promise<number> {
  const due = await withSystem((db) =>
    rows<{ id: string; form_id: string; email: string; name: string | null; progress_percent: number; last_activity_at: Date }>(
      `SELECT a.id, a.form_id, c.email, c.name, a.progress_percent, a.last_activity_at FROM applications a
       JOIN candidates c ON c.id = a.candidate_id AND c.email IS NOT NULL AND NOT c.reminders_opt_out AND c.status = 'ACTIVE'
       JOIN (${openForms()}) f ON f.id = a.form_id
       WHERE a.status = 'DRAFT' AND a.deleted_at IS NULL AND a.reminder_sent_at IS NULL
         AND a.last_activity_at < now() - interval '48 hours' AND (f.closes_at IS NULL OR f.closes_at > now())
       LIMIT 200`,
      [],
      db,
    ),
  );
  let n = 0;
  for (const a of due) {
    const forms = await withSystem((db) => rows<FormInfo>(`${openForms()} AND f.id = $1`, [a.form_id], db));
    const f = forms[0];
    if (!f) continue;
    await withTenant(f.project_id, async (db) => {
      n += await notify(db, { projectId: f.project_id, formId: f.id, event: 'DRAFT_REMINDER', dedupeKey: `REMINDER:${a.id}:${a.last_activity_at.getTime()}`, candidateEmail: a.email, vars: vars(f, { name: a.name, email: a.email, progress: a.progress_percent }) });
      await db.query(`UPDATE applications SET reminder_sent_at = now() WHERE id = $1`, [a.id]);
    });
  }
  return n;
}

export async function formOpenings(): Promise<number> {
  const forms = await withSystem((db) =>
    rows<FormInfo>(`${openForms()} AND f.opens_at IS NOT NULL AND f.opens_at <= now() AND f.opens_at > now() - interval '7 days' AND f.open_notified_at IS NULL`, [], db),
  );
  let n = 0;
  for (const f of forms)
    await withTenant(f.project_id, async (db) => {
      n += await notify(db, { projectId: f.project_id, formId: f.id, event: 'FORM_OPENING', dedupeKey: `OPENING:${f.id}:${f.opens_at!.getTime()}`, vars: vars(f) });
      await db.query(`UPDATE forms SET open_notified_at = now() WHERE id = $1`, [f.id]);
    });
  return n;
}

export async function formClosings(): Promise<number> {
  const forms = await withSystem((db) =>
    rows<FormInfo>(`${openForms()} AND f.closes_at IS NOT NULL AND f.closes_at > now() AND f.closes_at <= now() + interval '24 hours' AND f.close_notified_at IS NULL`, [], db),
  );
  let n = 0;
  for (const f of forms)
    await withTenant(f.project_id, async (db) => {
      const drafts = await rows<{ id: string; email: string; name: string | null; progress_percent: number }>(
        `SELECT a.id, c.email, c.name, a.progress_percent FROM applications a JOIN candidates c ON c.id = a.candidate_id
         WHERE a.form_id = $1 AND a.status = 'DRAFT' AND a.deleted_at IS NULL AND c.email IS NOT NULL AND NOT c.reminders_opt_out`,
        [f.id],
        db,
      );
      for (const d of drafts)
        n += await notify(db, { projectId: f.project_id, formId: f.id, event: 'FORM_CLOSING', dedupeKey: `CLOSING:${d.id}:${f.closes_at!.getTime()}`, candidateEmail: d.email, vars: vars(f, { name: d.name, email: d.email, progress: d.progress_percent }) });
      await db.query(`UPDATE forms SET close_notified_at = now() WHERE id = $1`, [f.id]);
    });
  return n;
}

/* Uploads no answer refers to (replaced, or of an abandoned draft) after ABANDONED_UPLOAD_HOURS; expired exports. */
export async function cleanUp(): Promise<{ documents: number; exports: number }> {
  const docs = await withSystem((db) =>
    rows<{ id: string; storage_key: string; project_id: string; size_bytes: number }>(
      `DELETE FROM application_documents d USING applications a
       WHERE a.id = d.application_id AND d.created_at < now() - make_interval(hours => $1)
         AND NOT (coalesce(a.answers -> d.field_key, '[]'::jsonb) ? d.id::text)
       RETURNING d.id, d.storage_key, d.project_id, d.size_bytes`,
      [config.uploads.abandonedHours],
      db,
    ),
  );
  for (const d of docs) await storage.remove(d.storage_key).catch(() => undefined);
  if (docs.length)
    await withSystem(async (db) => {
      const byProject = new Map<string, number>();
      for (const d of docs) byProject.set(d.project_id, (byProject.get(d.project_id) ?? 0) + d.size_bytes);
      for (const [p, bytes] of byProject) await db.query(`UPDATE projects SET storage_bytes = greatest(0, storage_bytes - $2) WHERE id = $1`, [p, bytes]);
    });
  const exports = await withSystem((db) =>
    rows<{ storage_key: string }>(
      `WITH old AS (SELECT id, storage_key FROM export_jobs WHERE expires_at <= now() AND storage_key IS NOT NULL FOR UPDATE)
       UPDATE export_jobs e SET storage_key = NULL FROM old WHERE e.id = old.id RETURNING old.storage_key`,
      [],
      db,
    ),
  );
  for (const e of exports) if (e.storage_key) await storage.remove(e.storage_key).catch(() => undefined);
  await withSystem((db) => db.query(`DELETE FROM staff_sessions WHERE expires_at < now() - interval '7 days'`));
  await withSystem((db) => db.query(`DELETE FROM platform_sessions WHERE expires_at < now() - interval '7 days'`));
  await withSystem((db) => db.query(`DELETE FROM user_tokens WHERE expires_at < now() - interval '30 days'`));
  return { documents: docs.length, exports: exports.length };
}

export async function runJobsOnce(): Promise<void> {
  await exclusively('forms-platform-jobs', async () => {
    for (const [name, job] of [
      ['reminders', remindDrafts],
      ['openings', formOpenings],
      ['closings', formClosings],
      ['exports', runExports],
      ['notifications', () => deliverDue()],
      ['clean-up', cleanUp],
      ['subscription-reminders', () => remindSubscriptions()],
      /* Applications submitted before People existed (or whose link failed) join People. */
      ['people', () => linkPending(20_000)],
    ] as const) {
      try {
        await job();
      } catch (err) {
        logger.error({ err, job: name }, 'background job failed');
      }
    }
  });
}

let timer: NodeJS.Timeout | null = null;
export function startJobs(): void {
  if (!config.jobs.enabled || timer) return;
  const tick = () => void runJobsOnce().catch((err) => logger.error({ err }, 'jobs failed'));
  timer = setInterval(tick, config.jobs.intervalSeconds * 1000);
  timer.unref();
  setTimeout(tick, 2000).unref();
}
export function stopJobs(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
