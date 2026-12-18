import { config } from '../config';
import { one, rows, withSystem } from '../db/pool';
import { logger } from '../lib/logger';
import { PLATFORM_DEFAULTS } from '../modules/platform';
import { sendMail, systemMail } from '../services/mailer';
import { dayOf, subscriptionsOn } from './plans';

/*
 * Expiry reminders (a background job): the administrators of an active project that has a plan get an e-mail at each of
 * the plan's reminder days before the subscription ends, and one when it has ended. Projects without a plan get none.
 *
 * Each reminder is recorded (subscription_reminders) before it is sent, so it goes once, also when several processes or
 * runs overlap. When several reminder days have passed at once (a subscription started 5 days before its end, a job that
 * did not run), one e-mail goes, for the nearest. A renewed subscription has a new end, so it is reminded again. Ends more
 * than 3 days past are not announced (a project that expired long ago gets no e-mail when this starts).
 */
const DAY = 86_400_000;

interface Due {
  id: string;
  name: string;
  timezone: string;
  expires_at: Date;
  plan_name: string;
  reminder_days: number[];
}

export async function remindSubscriptions(now = new Date()): Promise<number> {
  /* Subscriptions switched off: nothing expires, so nothing to announce. */
  if (!subscriptionsOn()) return 0;
  const due = await withSystem((db) =>
    rows<Due>(
      `SELECT p.id, p.name, p.timezone, p.expires_at, sp.name AS plan_name, sp.reminder_days
       FROM projects p JOIN subscription_plans sp ON sp.id = p.plan_id
       WHERE p.status = 'ACTIVE' AND p.expires_at IS NOT NULL AND p.expires_at > $1::timestamptz - interval '3 days'
         AND p.expires_at <= $1::timestamptz + make_interval(days => (SELECT coalesce(max(d), 0) FROM unnest(sp.reminder_days) d))
       LIMIT 500`,
      [now],
      db,
    ),
  );
  if (!due.length) return 0;
  const platform = { ...PLATFORM_DEFAULTS, ...((await withSystem((db) => one<{ settings: Record<string, unknown> }>(`SELECT settings FROM platform_settings WHERE id`, [], db)))?.settings ?? {}) };
  let sent = 0;
  for (const p of due) {
    const left = new Date(p.expires_at).getTime() - now.getTime();
    /* The reminder days passed (0: the end itself). */
    const reached = left <= 0 ? [0] : p.reminder_days.filter((d) => left <= d * DAY);
    if (!reached.length) continue;
    try {
      const result = await withSystem(async (db) => {
        const fresh = await rows<{ days_before: number }>(
          `INSERT INTO subscription_reminders (project_id, expires_at, days_before) SELECT $1, $2, unnest($3::int[])
           ON CONFLICT DO NOTHING RETURNING days_before`,
          [p.id, p.expires_at, reached],
          db,
        );
        if (!fresh.length) return null;
        const admins = await rows<{ email: string; name: string }>(
          `SELECT DISTINCT u.email, u.name FROM project_memberships m JOIN users u ON u.id = m.user_id
           JOIN membership_roles mr ON mr.membership_id = m.id JOIN roles r ON r.id = mr.role_id AND r.system_key = 'project_admin'
           WHERE m.project_id = $1 AND m.status = 'ACTIVE' AND u.status IN ('ACTIVE', 'INVITED')`,
          [p.id],
          db,
        );
        const nearest = Math.min(...fresh.map((f) => f.days_before));
        await db.query(`UPDATE subscription_reminders SET recipients = $4 WHERE project_id = $1 AND expires_at = $2 AND days_before = $3`, [p.id, p.expires_at, nearest, admins.length]);
        return admins;
      });
      if (!result) continue;
      const daysLeft = left <= 0 ? 0 : Math.ceil(left / DAY);
      for (const a of result) {
        await sendMail(
          systemMail.subscriptionExpiry(a.email, a.name, {
            projectName: p.name,
            planName: p.plan_name,
            endsOn: dayOf(p.expires_at, p.timezone),
            daysLeft,
            url: `${config.appUrl}/manage/subscription`,
            platformName: String(platform.name),
            supportEmail: platform.supportEmail as string | null,
            supportPhone: platform.supportPhone as string | null,
          }),
        );
        sent++;
      }
    } catch (err) {
      logger.error({ err, project: p.id }, 'subscription reminder failed');
    }
  }
  return sent;
}
