import { z } from 'zod';
import { one, rows } from '../db/pool';
import { Api } from '../http/api';
import { AppError } from '../http/errors';
import { created, ok } from '../http/respond';
import { listQuery, offset, pageMeta } from '../lib/paging';
import { email, idParams, text, uuid } from '../lib/text';
import { EVENT_INFO, EVENTS, SECURITY_EVENTS, unknownVariables, VARIABLES } from '../notifications/defaults';
import { audit, staffActor } from '../services/audit';

/* Notification templates of the project and the delivery log. Only the allow-listed variables may be used. */
export const notificationsApi = new Api('Notifications');
const api = notificationsApi;

const templateBody = z
  .object({
    name: text('Name', 120),
    subject: text('Subject', 300),
    body: text('Body', 10000),
    enabled: z.boolean(),
    recipients: z.object({ candidate: z.boolean(), emails: z.array(email).max(20).default([]), roleIds: z.array(uuid()).max(20).default([]) }).strict(),
  })
  .strict();

function checkVariables(subject: string, body: string) {
  const bad = [...unknownVariables(subject), ...unknownVariables(body)];
  if (bad.length) throw AppError.validation(bad.map((v) => ({ field: 'body.body', message: `Unknown variable {{${v}}}` })));
}

api.get('/manage/notifications', { auth: 'staff', permission: 'notifications.view', summary: 'Templates, events and variables' }, async ({ db }) =>
  ok({
    templates: await rows(`SELECT t.id, t.form_id, f.name AS form_name, t.event, t.name, t.subject, t.body, t.enabled, t.recipients, t.updated_at FROM notification_templates t LEFT JOIN forms f ON f.id = t.form_id ORDER BY t.event, t.form_id NULLS FIRST`, [], db),
    events: EVENTS.map((e) => ({ event: e, ...EVENT_INFO[e] })),
    variables: Object.entries(VARIABLES).map(([name, description]) => ({ name, description })),
  }),
);

api.put('/manage/notifications/:id', { auth: 'staff', permission: 'notifications.manage', summary: 'Change a template', params: idParams, body: templateBody }, async ({ db, staff, params, body, req }) => {
  checkVariables(body.subject, body.body);
  if (body.recipients.roleIds.length) {
    const found = await rows(`SELECT id FROM roles WHERE id = ANY($1::uuid[])`, [body.recipients.roleIds], db);
    if (found.length !== new Set(body.recipients.roleIds).size) throw AppError.validation([{ field: 'body.recipients.roleIds', message: 'Unknown role' }]);
  }
  /* Security e-mails go only to the person concerned: their recipients cannot be changed. */
  const r = await db.query(
    `UPDATE notification_templates SET name = $2, subject = $3, body = $4, enabled = $5,
       recipients = CASE WHEN event = ANY($7::text[]) THEN recipients ELSE $6 END WHERE id = $1`,
    [params.id, body.name, body.subject, body.body, body.enabled, JSON.stringify(body.recipients), SECURITY_EVENTS],
  );
  if (!r.rowCount) throw AppError.notFound('Template not found');
  await audit(db, req, { projectId: staff.project.id, action: 'notification.template_changed', resource: 'notification_template', resourceId: params.id, actor: staffActor(staff), details: { enabled: body.enabled } });
  return ok(null, 'Template saved');
});

/* A form's own template for an event (overrides the project's). */
api.post(
  '/manage/notifications',
  { auth: 'staff', permission: 'notifications.manage', summary: "Add a form's own template for an event", status: 201, body: templateBody.extend({ event: z.enum(EVENTS), formId: uuid('Form') }) },
  async ({ db, staff, body, req }) => {
    checkVariables(body.subject, body.body);
    if (SECURITY_EVENTS.includes(body.event)) throw AppError.validation([{ field: 'body.event', message: 'This e-mail is configured for the whole project' }]);
    if (!(await one(`SELECT 1 FROM forms WHERE id = $1`, [body.formId], db))) throw AppError.validation([{ field: 'body.formId', message: 'Unknown form' }]);
    const r = await one<{ id: string }>(
      `INSERT INTO notification_templates (project_id, form_id, event, name, subject, body, enabled, recipients) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [staff.project.id, body.formId, body.event, body.name, body.subject, body.body, body.enabled, JSON.stringify(body.recipients)],
      db,
    );
    await audit(db, req, { projectId: staff.project.id, action: 'notification.template_created', resource: 'notification_template', resourceId: r!.id, actor: staffActor(staff), details: { event: body.event, formId: body.formId } });
    return created({ id: r!.id }, 'Template added');
  },
);

api.delete('/manage/notifications/:id', { auth: 'staff', permission: 'notifications.manage', summary: "Remove a form's own template", params: idParams }, async ({ db, staff, params, req }) => {
  const t = await one<{ form_id: string | null }>(`SELECT form_id FROM notification_templates WHERE id = $1`, [params.id], db);
  if (!t) throw AppError.notFound('Template not found');
  if (!t.form_id) throw AppError.conflict('Project templates cannot be deleted; disable them instead.');
  await db.query(`DELETE FROM notification_templates WHERE id = $1`, [params.id]);
  await audit(db, req, { projectId: staff.project.id, action: 'notification.template_deleted', resource: 'notification_template', resourceId: params.id, actor: staffActor(staff) });
  return ok(null, 'Template removed');
});

api.get(
  '/manage/notifications/log',
  { auth: 'staff', permission: 'notifications.view', summary: 'Delivery log', query: listQuery(['created_at'] as const).extend({ status: z.enum(['PENDING', 'SENT', 'FAILED', 'SKIPPED']).optional() }) },
  async ({ db, query }) => {
    const values: unknown[] = [];
    let w = 'true';
    if (query.status) {
      values.push(query.status);
      w = `status = $1`;
    }
    const total = (await one<{ n: number }>(`SELECT count(*) AS n FROM notification_logs WHERE ${w}`, values, db))!.n;
    const list = await rows(
      `SELECT id, event, recipient, subject, status, attempts, last_error, created_at, sent_at, next_attempt_at FROM notification_logs WHERE ${w}
       ORDER BY created_at DESC LIMIT ${query.limit} OFFSET ${offset(query)}`,
      values,
      db,
    );
    return ok(list, 'Log', pageMeta(query, total));
  },
);

api.post('/manage/notifications/log/:id/retry', { auth: 'staff', permission: 'notifications.manage', summary: 'Retry a failed message', params: idParams }, async ({ db, staff, params, req }) => {
  const r = await db.query(`UPDATE notification_logs SET status = 'PENDING', attempts = 0, next_attempt_at = now() WHERE id = $1 AND status = 'FAILED'`, [params.id]);
  if (!r.rowCount) throw AppError.notFound('No failed message with this id');
  await audit(db, req, { projectId: staff.project.id, action: 'notification.retried', resource: 'notification_log', resourceId: params.id, actor: staffActor(staff) });
  return ok(null, 'Queued again');
});
