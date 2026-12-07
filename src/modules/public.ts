import crypto from 'node:crypto';
import type { Request } from 'express';
import { z } from 'zod';
import { config } from '../config';
import { lockKey, one, rows, type Db, type TxClient } from '../db/pool';
import {
  checkAnswers,
  FILE_TYPES,
  locatedFields,
  progressOf,
  type Answers,
  type FieldDef,
  type FormSchema,
} from '../engine';
import { availabilityOf, formById, labelSnapshot, mastersFor, todayFor, versionById, type Availability, type FormRow } from '../forms/service';
import { Api, type PublicTarget } from '../http/api';
import { loadCandidate, type Candidate } from '../http/auth';
import { AppError, ERROR_CODES } from '../http/errors';
import { created, ok } from '../http/respond';
import { readUpload, singleFile, uploadedFile } from '../http/upload';
import { DEFAULT_FILE_KINDS, detectFileType, IMAGE_KINDS } from '../lib/file-type';
import { utcToZoned } from '../lib/dates';
import { hashPassword, passwordMatches, passwordSchema } from '../lib/passwords';
import { email, MOBILE_RE, normaliseMobile, text, uuid } from '../lib/text';
import { hashOneTime, hashOtp, newOneTimeToken, otpMatches, randomOtp, signFileLink, signToken } from '../lib/tokens';
import { formLink, notify, securityMail } from '../notifications/service';
import { audit } from '../services/audit';
import { sendMail, systemMail } from '../services/mailer';
import { scanUpload } from '../services/scanner';
import { sendOtpSms } from '../services/sms';
import { storage } from '../services/storage';

/*
 * The candidate side: /{projectSlug}[/{formSlug}]. Every endpoint works in the tenant transaction of the project the
 * public path resolves to (server-side); nothing the candidate sends chooses the project or the form.
 *
 * Who owns an application: a signed-in candidate of this project (ACCOUNT / OTP forms), or, on an ANONYMOUS form, whoever
 * holds its resume token (256 bits, only an HMAC stored, expiring). Another candidate's application is never found: the
 * answer is the same as for one that does not exist.
 *
 * Hidden answers: answers of fields, sections and pages that do not apply (conditions, inactive fields) are dropped by the
 * server on every save and at submission, so they are never stored or counted.
 */
export const publicApi = new Api('Public forms');
const api = publicApi;

const RESUME_HEADER = 'x-resume-token';
const formParams = z.object({ projectSlug: z.string().max(60), formSlug: z.string().max(60) });
const projectParams = z.object({ projectSlug: z.string().max(60) });

interface Loaded {
  form: FormRow;
  project: { id: string; name: string; slug: string; status: string; expired: boolean; settings: Record<string, unknown>; max_submissions: number | null; max_storage_mb: number | null; storage_bytes: number };
  availability: Availability;
}

async function load(db: Db, target: PublicTarget, lock = false): Promise<Loaded> {
  const form = await formById(db, target.formId, lock);
  const project = (await one<Loaded['project']>(
    `SELECT p.id, p.name, p.slug, p.status, (p.expires_at IS NOT NULL AND p.expires_at <= now()) AS expired, p.settings,
            coalesce(p.max_submissions, sp.max_submissions) AS max_submissions, coalesce(p.max_storage_mb, sp.max_storage_mb) AS max_storage_mb, p.storage_bytes
     FROM projects p LEFT JOIN subscription_plans sp ON sp.id = p.plan_id WHERE p.id = $1`,
    [target.projectId],
    db,
  ))!;
  const availability = availabilityOf(form, project);
  /* Not public at all (draft, archived, project inactive): as if it did not exist. */
  if (!availability.state) throw AppError.notFound('This form is not available.');
  return { form, project, availability };
}

/* What the candidate may know of the schema: no staff flags. */
function publicSchema(schema: FormSchema): FormSchema {
  const clean = (f: FieldDef): FieldDef => {
    const { flags: _flags, ...rest } = f;
    return { ...rest, ...(rest.repeater ? { repeater: { ...rest.repeater, fields: rest.repeater.fields.map(clean) } } : {}) };
  };
  return { ...schema, pages: schema.pages.map((p) => ({ ...p, sections: p.sections.map((s) => ({ ...s, fields: s.fields.map(clean) })) })) };
}

async function publicMasters(db: Db, schema: FormSchema) {
  const all = await mastersFor(db, schema);
  return Object.fromEntries(Object.entries(all).map(([k, items]) => [k, items.filter((i) => i.active)]));
}

function branding(l: Loaded) {
  const project = (l.project.settings.branding ?? {}) as Record<string, unknown>;
  return { ...project, ...stripEmpty(l.form.branding) };
}
const stripEmpty = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o ?? {}).filter(([, v]) => v !== null && v !== ''));

function describe(l: Loaded, redirectTo: string | null, website = false) {
  const f = l.form;
  return {
    /* website: the project shows a public website at /{projectSlug} (the form page links back to it). */
    project: { name: l.project.name, slug: l.project.slug, branding: l.project.settings.branding ?? {}, contact: l.project.settings.contact ?? null, website },
    form: {
      slug: f.slug,
      name: f.name,
      description: f.description,
      authMode: f.auth_mode,
      timezone: f.timezone,
      opensAt: f.opens_at,
      closesAt: f.closes_at,
      opensLocal: f.opens_at ? utcToZoned(f.opens_at, f.timezone) : null,
      closesLocal: f.closes_at ? utcToZoned(f.closes_at, f.timezone) : null,
      allowMultiple: f.allow_multiple,
      allowEditAfterSubmit: f.allow_edit_after_submit,
      messages: { instructions: f.messages.instructions, terms: f.messages.terms, privacy: f.messages.privacy, success: f.messages.success },
    },
    branding: branding(l),
    availability: { state: l.availability.state, message: l.availability.message },
    redirectTo,
  };
}

/* The form page: availability, branding and, while it is open, the published schema. */
async function formPage(db: Db, target: PublicTarget) {
  const l = await load(db, target);
  const site = await one<{ on: boolean }>(`SELECT enabled AND published IS NOT NULL AS on FROM project_websites WHERE project_id = $1`, [target.projectId], db);
  const out: Record<string, unknown> = describe(l, target.redirectTo, !!site?.on);
  if (l.availability.state === 'OPEN') {
    const v = await versionById(db, l.form.published_version_id!);
    out.schema = publicSchema(v.schema);
    out.masters = await publicMasters(db, v.schema);
    out.versionNo = v.version_no;
  }
  return out;
}

api.get('/public/p/:projectSlug', { auth: 'public-form', summary: "A project's default form", params: projectParams }, async ({ db, target }) => ok(await formPage(db, target)));
api.get('/public/p/:projectSlug/:formSlug', { auth: 'public-form', summary: 'A public form', params: formParams }, async ({ db, target }) => ok(await formPage(db, target)));

/* ----------------------------------------------------------------------------------------------- candidate accounts */

const mobile = z
  .string()
  .trim()
  .transform(normaliseMobile)
  .refine((v) => MOBILE_RE.test(v), 'Enter a valid 10-digit mobile number');

/* Sends a new code; within a minute of the last one: refused (429), or with `quiet` nothing is sent (the last code stays valid). */
async function issueOtp(
  db: TxClient,
  c: { id: string; email: string | null; mobile: string | null },
  channel: 'email' | 'mobile',
  projectName: string,
  quiet = false,
  reset?: { projectId: string },
) {
  const projectId = reset?.projectId ?? '';
  const prev = await one<{ wait: boolean }>(
    `SELECT (otp_sent_at IS NOT NULL AND otp_sent_at > now() - make_interval(secs => $2)) AS wait FROM candidates WHERE id = $1`,
    [c.id, config.otp.resendSeconds],
    db,
  );
  if (prev?.wait) {
    if (quiet) return;
    throw AppError.tooMany('A code was sent a moment ago. Please wait a minute before asking for a new one.');
  }
  const code = config.otp.fixed ?? randomOtp();
  await db.query(
    `UPDATE candidates SET otp_hash = $2, otp_expires_at = now() + make_interval(secs => $3), otp_sent_at = now(), otp_attempts = 0 WHERE id = $1`,
    [c.id, hashOtp(c.id, code), config.otp.ttlSeconds],
  );
  if (channel === 'mobile') db.afterCommit(() => sendOtpSms(c.mobile!, code));
  else {
    /* A password reset in the project's own wording (the code is always added by the server). */
    const custom = reset ? await securityMail(db, projectId, 'PASSWORD_RESET', c.email!, { 'project.name': projectName }, { code }) : null;
    const mail = custom ?? systemMail.otp(c.email!, code, projectName);
    db.afterCommit(() => sendMail(mail));
  }
}

/* Checks a code: a wrong one counts; after the limit the code is spent. The counter is committed even when refused. */
async function checkOtp(db: TxClient, candidateId: string, code: string): Promise<'ok' | 'wrong' | 'expired'> {
  const c = await one<{ otp_hash: string | null; live: boolean; otp_attempts: number }>(
    `SELECT otp_hash, (otp_expires_at > now()) AS live, otp_attempts FROM candidates WHERE id = $1 FOR UPDATE`,
    [candidateId],
    db,
  );
  if (!c?.otp_hash || !c.live || c.otp_attempts >= config.otp.maxAttempts) return 'expired';
  if (!otpMatches(candidateId, code, c.otp_hash)) {
    await db.query(`UPDATE candidates SET otp_attempts = otp_attempts + 1 WHERE id = $1`, [candidateId]);
    return 'wrong';
  }
  await db.query(`UPDATE candidates SET otp_hash = NULL, otp_expires_at = NULL, otp_attempts = 0 WHERE id = $1`, [candidateId]);
  return 'ok';
}

async function candidateSession(db: Db, candidateId: string, projectId: string) {
  const c = (await one<{ session_version: number; name: string | null; email: string | null; mobile: string | null }>(
    `UPDATE candidates SET last_login_at = now(), failed_logins = 0, locked_until = NULL WHERE id = $1 RETURNING session_version, name, email, mobile`,
    [candidateId],
    db,
  ))!;
  const { token, expiresAt } = signToken('candidate', { sub: candidateId, sid: crypto.randomUUID(), pid: projectId, sv: c.session_version }, config.candidateSessionHours);
  return { token, expiresAt, candidate: { name: c.name, email: c.email, mobile: c.mobile } };
}

const welcome = async (db: TxClient, l: Loaded, candidateId: string, c: { name: string | null; email: string | null }) =>
  notify(db, {
    projectId: l.project.id,
    formId: l.form.id,
    event: 'WELCOME',
    dedupeKey: `WELCOME:${candidateId}`,
    candidateEmail: c.email,
    vars: baseVars(l, { candidateName: c.name, candidateEmail: c.email }),
  });

function baseVars(l: Loaded, x: { candidateName?: string | null; candidateEmail?: string | null; number?: string | null; submittedAt?: Date | null; progress?: number; status?: string | null }) {
  const tz = l.form.timezone;
  return {
    'project.name': l.project.name,
    'form.name': l.form.name,
    'form.link': formLink(l.project.slug, l.form.slug),
    'form.opensAt': l.form.opens_at ? utcToZoned(l.form.opens_at, tz).replace('T', ' ') : '',
    'form.closesAt': l.form.closes_at ? utcToZoned(l.form.closes_at, tz).replace('T', ' ') : '',
    'candidate.name': x.candidateName ?? '',
    'candidate.email': x.candidateEmail ?? '',
    'application.number': x.number ?? '',
    'application.submittedAt': x.submittedAt ? utcToZoned(x.submittedAt, tz).replace('T', ' ') : '',
    'application.progress': x.progress !== undefined ? String(x.progress) : '',
    'application.status': x.status ?? '',
  };
}

const requireMode = (l: Loaded, ...modes: FormRow['auth_mode'][]) => {
  if (!modes.includes(l.form.auth_mode)) throw AppError.notFound('Not available for this form');
};

/* Sign-up/sign-in is possible while a form is open or a candidate may come back to a draft. */
const signInAllowed = (l: Loaded) => l.availability.state === 'OPEN' || l.form.allow_draft_view_after_close;

api.post(
  '/public/p/:projectSlug/:formSlug/auth/register',
  {
    auth: 'public-form',
    limited: true,
    summary: 'Create a candidate account (email + password); a code is e-mailed to verify the address',
    params: formParams,
    body: z.object({ name: text('Name', 150), email, password: passwordSchema }).strict(),
  },
  async ({ db, target, body, req }) => {
    const l = await load(db, target);
    requireMode(l, 'ACCOUNT');
    if (l.availability.state !== 'OPEN') throw AppError.conflict(l.availability.message ?? 'Registration is closed.', ERROR_CODES.UNAVAILABLE_FORM);
    const existing = await one<{ id: string; email_verified_at: Date | null }>(`SELECT id, email_verified_at FROM candidates WHERE email = $1 FOR UPDATE`, [body.email], db);
    if (existing?.email_verified_at) throw AppError.conflict('An account with this e-mail exists. Sign in instead.', 'ACCOUNT_EXISTS');
    let id = existing?.id;
    const hash = await hashPassword(body.password);
    if (id) await db.query(`UPDATE candidates SET name = $2, password_hash = $3 WHERE id = $1`, [id, body.name, hash]);
    else
      id = (await one<{ id: string }>(
        `INSERT INTO candidates (project_id, name, email, password_hash, source_form_id) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [l.project.id, body.name, body.email, hash, l.form.id],
        db,
      ))!.id;
    await issueOtp(db, { id, email: body.email, mobile: null }, 'email', l.project.name);
    await audit(db, req, { projectId: l.project.id, action: 'candidate.registered', resource: 'candidate', resourceId: id, actor: { kind: 'CANDIDATE', id } });
    return created({ verification: 'email' }, 'Enter the code we sent to your e-mail');
  },
);

api.post(
  '/public/p/:projectSlug/:formSlug/auth/login',
  {
    auth: 'public-form',
    limited: true,
    summary: 'Candidate sign-in with e-mail and password',
    params: formParams,
    body: z.object({ email, password: z.string().min(1).max(200) }).strict(),
  },
  async ({ db, target, body }) => {
    const l = await load(db, target);
    requireMode(l, 'ACCOUNT');
    if (!signInAllowed(l)) throw AppError.conflict(l.availability.message ?? 'This form is closed.', ERROR_CODES.UNAVAILABLE_FORM);
    const c = await one<{ id: string; password_hash: string | null; status: string; email_verified_at: Date | null; locked: boolean }>(
      `SELECT id, password_hash, status, email_verified_at, (locked_until IS NOT NULL AND locked_until > now()) AS locked FROM candidates WHERE email = $1 FOR UPDATE`,
      [body.email],
      db,
    );
    const match = await passwordMatches(body.password, c?.password_hash);
    if (!c || c.status !== 'ACTIVE' || c.locked || !match) {
      if (c && !c.locked)
        await db.query(
          `UPDATE candidates SET failed_logins = failed_logins + 1, locked_until = CASE WHEN failed_logins + 1 >= $2 THEN now() + make_interval(mins => $3) END WHERE id = $1`,
          [c.id, config.lockout.attempts, config.lockout.lockMinutes],
        );
      /* The counter is kept: this answer is a reply, not a rolled-back error. */
      return { kind: 'json', status: 401, body: { success: false, status: 401, message: c?.locked ? 'Too many failed attempts. Try again later.' : 'Incorrect email or password.', data: null, error: { code: 'UNAUTHORIZED' } } };
    }
    if (!c.email_verified_at) {
      await issueOtp(db, { id: c.id, email: body.email, mobile: null }, 'email', l.project.name, true);
      return ok({ verification: 'email' }, 'Verify your e-mail: enter the code we sent');
    }
    return ok(await candidateSession(db, c.id, l.project.id), 'Signed in');
  },
);

const otpTarget = z.object({ email: email.optional(), mobile: mobile.optional() }).strict();

/* OTP forms: a code to the e-mail or mobile number (the account is created on first use). ACCOUNT forms: a verification or reset code. */
api.post(
  '/public/p/:projectSlug/:formSlug/auth/otp',
  { auth: 'public-form', limited: true, summary: 'Send a one-time code', params: formParams, body: otpTarget.extend({ purpose: z.enum(['signin', 'verify', 'reset']).default('signin') }) },
  async ({ db, target, body, req }) => {
    const l = await load(db, target);
    const channel = l.form.auth_mode === 'OTP_MOBILE' ? 'mobile' : 'email';
    if (l.form.auth_mode === 'ANONYMOUS') throw AppError.notFound('Not available for this form');
    if (!signInAllowed(l)) throw AppError.conflict(l.availability.message ?? 'This form is closed.', ERROR_CODES.UNAVAILABLE_FORM);
    const value = channel === 'mobile' ? body.mobile : body.email;
    if (!value) throw AppError.validation([{ field: `body.${channel}`, message: channel === 'mobile' ? 'Mobile number is required' : 'Email is required' }]);
    const column = channel === 'mobile' ? 'mobile' : 'email';
    let c = await one<{ id: string; email: string | null; mobile: string | null; status: string }>(`SELECT id, email, mobile, status FROM candidates WHERE ${column} = $1 FOR UPDATE`, [value], db);
    if (l.form.auth_mode === 'ACCOUNT') {
      /* Verification and reset codes only for accounts that exist; the answer is the same either way. */
      if (c && c.status === 'ACTIVE') await issueOtp(db, c, 'email', l.project.name, false, body.purpose === 'reset' ? { projectId: l.project.id } : undefined);
      return ok({ sent: true }, 'If an account exists, a code has been sent.');
    }
    if (!c) {
      if (l.availability.state !== 'OPEN') return ok({ sent: true }, 'If you have an application, a code has been sent.');
      c = (await one<{ id: string; email: string | null; mobile: string | null; status: string }>(
        `INSERT INTO candidates (project_id, ${column}, source_form_id) VALUES ($1, $2, $3) RETURNING id, email, mobile, status`,
        [l.project.id, value, l.form.id],
        db,
      ))!;
      await audit(db, req, { projectId: l.project.id, action: 'candidate.registered', resource: 'candidate', resourceId: c.id, actor: { kind: 'CANDIDATE', id: c.id } });
    }
    if (c.status !== 'ACTIVE') return ok({ sent: true }, 'A code has been sent.');
    await issueOtp(db, c, channel, l.project.name);
    return ok({ sent: true, channel }, 'A code has been sent.');
  },
);

api.post(
  '/public/p/:projectSlug/:formSlug/auth/verify',
  {
    auth: 'public-form',
    limited: true,
    summary: 'Verify a one-time code (sign-in, e-mail verification or password reset)',
    params: formParams,
    body: otpTarget.extend({ code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code'), newPassword: passwordSchema.optional(), name: text('Name', 150).optional() }),
  },
  async ({ db, target, body, req }) => {
    const l = await load(db, target);
    if (l.form.auth_mode === 'ANONYMOUS') throw AppError.notFound('Not available for this form');
    const channel = l.form.auth_mode === 'OTP_MOBILE' ? 'mobile' : 'email';
    const value = channel === 'mobile' ? body.mobile : body.email;
    const c = value
      ? await one<{ id: string; status: string; email_verified_at: Date | null; name: string | null; email: string | null }>(
          `SELECT id, status, email_verified_at, name, email FROM candidates WHERE ${channel === 'mobile' ? 'mobile' : 'email'} = $1`,
          [value],
          db,
        )
      : null;
    const result = c && c.status === 'ACTIVE' ? await checkOtp(db, c.id, body.code) : 'wrong';
    if (result !== 'ok')
      return { kind: 'json', status: 422, body: { success: false, status: 422, message: result === 'expired' ? 'The code has expired. Ask for a new one.' : 'The code is not correct.', data: null, error: { code: 'VALIDATION_ERROR', details: [{ field: 'body.code', message: result === 'expired' ? 'The code has expired' : 'The code is not correct' }] } } };
    const firstTime = !c!.email_verified_at;
    if (body.newPassword) await db.query(`UPDATE candidates SET password_hash = $2, session_version = session_version + 1 WHERE id = $1`, [c!.id, await hashPassword(body.newPassword)]);
    if (body.name) await db.query(`UPDATE candidates SET name = $2 WHERE id = $1`, [c!.id, body.name]);
    if (firstTime) {
      await db.query(`UPDATE candidates SET email_verified_at = now() WHERE id = $1`, [c!.id]);
      await welcome(db, l, c!.id, { name: body.name ?? c!.name, email: c!.email });
    }
    await audit(db, req, { projectId: l.project.id, action: body.newPassword ? 'candidate.password_reset' : 'candidate.verified', resource: 'candidate', resourceId: c!.id, actor: { kind: 'CANDIDATE', id: c!.id } });
    return ok(await candidateSession(db, c!.id, l.project.id), 'Verified');
  },
);

api.post('/public/p/:projectSlug/:formSlug/auth/logout', { auth: 'public-form', summary: 'Sign out everywhere', params: formParams }, async ({ db, target, req }) => {
  const c = await loadCandidate(db, req, target.projectId);
  if (c) await db.query(`UPDATE candidates SET session_version = session_version + 1 WHERE id = $1`, [c.id]);
  return ok(null, 'Signed out');
});

api.patch(
  '/public/p/:projectSlug/:formSlug/me',
  { auth: 'public-form', summary: 'Candidate preferences (reminder e-mails)', params: formParams, body: z.object({ remindersOptOut: z.boolean() }).strict() },
  async ({ db, target, req, body }) => {
    const c = await loadCandidate(db, req, target.projectId);
    if (!c) throw AppError.unauthorized('Please sign in.');
    await db.query(`UPDATE candidates SET reminders_opt_out = $2 WHERE id = $1`, [c.id, body.remindersOptOut]);
    return ok({ remindersOptOut: body.remindersOptOut }, 'Saved');
  },
);

/* ------------------------------------------------------------------------------------------------- applications */

interface AppRow {
  id: string;
  project_id: string;
  form_id: string;
  version_id: string;
  candidate_id: string | null;
  status: 'DRAFT' | 'SUBMITTED';
  application_number: string | null;
  answers: Answers;
  progress: Record<string, unknown>;
  progress_percent: number;
  current_page_id: string | null;
  revision: number;
  submitted_at: Date | null;
  created_at: Date;
  updated_at: Date;
  submit_key: string | null;
  review_status: string | null;
}
const APP_COLUMNS = `id, project_id, form_id, version_id, candidate_id, status, application_number, answers, progress, progress_percent,
  current_page_id, revision, submitted_at, created_at, updated_at, submit_key, review_status`;

interface Owner {
  candidate: Candidate | null;
  resumeHash: string | null;
}

async function ownerOf(db: Db, req: Request, l: Loaded): Promise<Owner> {
  if (l.form.auth_mode === 'ANONYMOUS') {
    const token = req.header(RESUME_HEADER);
    return { candidate: null, resumeHash: token && token.length >= 20 && token.length <= 200 ? hashOneTime(token) : null };
  }
  const candidate = await loadCandidate(db, req, l.project.id);
  if (!candidate) throw AppError.unauthorized('Please sign in to continue.');
  return { candidate, resumeHash: null };
}

/* The caller's application of this form (a given id must be theirs), locked for an update when asked. */
async function findApplication(db: Db, l: Loaded, owner: Owner, id: string | undefined, lock = false): Promise<AppRow | null> {
  const forUpdate = lock ? 'FOR UPDATE' : '';
  if (owner.candidate)
    return one<AppRow>(
      `SELECT ${APP_COLUMNS} FROM applications WHERE form_id = $1 AND candidate_id = $2 AND deleted_at IS NULL AND ($3::uuid IS NULL OR id = $3)
       ORDER BY (status = 'DRAFT') DESC, created_at DESC LIMIT 1 ${forUpdate}`,
      [l.form.id, owner.candidate.id, id ?? null],
      db,
    );
  if (!owner.resumeHash) return null;
  return one<AppRow>(
    `SELECT ${APP_COLUMNS} FROM applications WHERE form_id = $1 AND resume_token_hash = $2 AND resume_expires_at > now() AND deleted_at IS NULL ${forUpdate}`,
    [l.form.id, owner.resumeHash],
    db,
  );
}

async function requireApplication(db: Db, req: Request, l: Loaded, lock = false) {
  const owner = await ownerOf(db, req, l);
  const id = typeof req.query.id === 'string' && /^[0-9a-f-]{36}$/i.test(req.query.id) ? req.query.id : undefined;
  const app = await findApplication(db, l, owner, id, lock);
  if (!app) throw AppError.notFound('Application not found');
  return { app, owner };
}

/* Drafts may be written while the form is open, or within the grace period for drafts started before the close. */
function canWrite(l: Loaded, app: Pick<AppRow, 'created_at'>): boolean {
  if (l.availability.state === 'OPEN') return true;
  if (l.availability.reason === 'AFTER_END' && l.form.grace_minutes > 0 && l.form.closes_at) {
    const until = l.form.closes_at.getTime() + l.form.grace_minutes * 60_000;
    return app.created_at < l.form.closes_at && Date.now() < until;
  }
  return false;
}
const closedError = (l: Loaded) => AppError.conflict(l.availability.message ?? 'This form is not open.', ERROR_CODES.UNAVAILABLE_FORM);

async function view(db: Db, l: Loaded, app: AppRow) {
  const v = await versionById(db, app.version_id);
  const docs = await rows<{ id: string; field_key: string; original_name: string; mime_type: string; size_bytes: number }>(
    `SELECT id, field_key, original_name, mime_type, size_bytes FROM application_documents WHERE application_id = $1 ORDER BY created_at`,
    [app.id],
    db,
  );
  return {
    application: {
      id: app.id,
      status: app.status,
      number: app.application_number,
      answers: app.answers,
      progress: app.progress,
      progressPercent: app.progress_percent,
      currentPageId: app.current_page_id,
      revision: app.revision,
      submittedAt: app.submitted_at,
      reviewStatus: app.review_status,
      versionNo: v.version_no,
      writable: app.status === 'DRAFT' ? canWrite(l, app) : l.form.allow_edit_after_submit && l.availability.state === 'OPEN',
    },
    schema: publicSchema(v.schema),
    masters: await publicMasters(db, v.schema),
    documents: docs,
  };
}

api.get('/public/p/:projectSlug/:formSlug/application', { auth: 'public-form', summary: 'My application of this form', params: formParams }, async ({ db, target, req }) => {
  const l = await load(db, target);
  const { app } = await requireApplication(db, req, l);
  if (app.status === 'DRAFT' && !canWrite(l, app) && !l.form.allow_draft_view_after_close) throw closedError(l);
  return ok(await view(db, l, app));
});

api.get('/public/p/:projectSlug/:formSlug/applications', { auth: 'public-form', summary: 'My applications of this form (signed-in candidates)', params: formParams }, async ({ db, target, req }) => {
  const l = await load(db, target);
  const owner = await ownerOf(db, req, l);
  if (!owner.candidate) throw AppError.notFound('Not available for this form');
  return ok(
    await rows(
      `SELECT id, status, application_number AS number, progress_percent AS "progressPercent", submitted_at AS "submittedAt", updated_at AS "updatedAt"
       FROM applications WHERE form_id = $1 AND candidate_id = $2 AND deleted_at IS NULL ORDER BY created_at DESC`,
      [l.form.id, owner.candidate.id],
      db,
    ),
  );
});

const emptyProgress = (schema: FormSchema, today: string) => progressOf(schema, {}, { today });

/* Start (or, where only one is allowed, return) the caller's application, bound to the current published version. */
api.post('/public/p/:projectSlug/:formSlug/application', { auth: 'public-form', summary: 'Start an application', params: formParams, status: 201 }, async ({ db, target, req }) => {
  const l = await load(db, target, true);
  if (l.availability.state !== 'OPEN') throw closedError(l);
  const owner = await ownerOf(db, req, l);
  if (owner.candidate) {
    await db.query(`SELECT id FROM candidates WHERE id = $1 FOR UPDATE`, [owner.candidate.id]);
    if (!l.form.allow_multiple) {
      const existing = await findApplication(db, l, owner, undefined);
      if (existing) return ok(await view(db, l, existing), 'Your application');
    }
  }
  const v = await versionById(db, l.form.published_version_id!);
  const today = todayFor(l.form);
  const progress = emptyProgress(v.schema, today);
  let resumeToken: string | null = null;
  if (!owner.candidate) resumeToken = newOneTimeToken();
  const app = (await one<AppRow>(
    `INSERT INTO applications (project_id, form_id, version_id, candidate_id, progress, progress_percent, current_page_id, resume_token_hash, resume_expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $9::int > 0 THEN now() + make_interval(days => $9::int) END)
     RETURNING ${APP_COLUMNS}`,
    [l.project.id, l.form.id, v.id, owner.candidate?.id ?? null, JSON.stringify(progress), progress.percent, v.schema.pages[0]?.id ?? null, resumeToken ? hashOneTime(resumeToken) : null, resumeToken ? config.resumeTokenDays : 0],
    db,
  ))!;
  await audit(db, req, { projectId: l.project.id, action: 'application.started', resource: 'application', resourceId: app.id, actor: { kind: 'CANDIDATE', id: owner.candidate?.id ?? null }, details: { formId: l.form.id, version: v.version_no } });
  return created({ ...(await view(db, l, app)), resumeToken }, 'Application started');
});

/*
 * Shares a lock on the master items the answers refer to, for the rest of the transaction: a concurrent deletion of one of
 * them waits and then finds this application among its dependencies, or (if it went first) the item is gone and the
 * answer is refused. Dependency checks cannot be raced.
 */
async function lockReferencedItems(db: Db, schema: FormSchema, answers: Record<string, unknown>) {
  const byList = new Map<string, Set<string>>();
  const add = (listId: string | undefined, code: unknown) => {
    if (!listId || typeof code !== 'string') return;
    if (!byList.has(listId)) byList.set(listId, new Set());
    byList.get(listId)!.add(code);
  };
  for (const { field } of locatedFields(schema)) {
    const v = answers[field.key];
    if (v === undefined || v === null) continue;
    if (field.optionsSource) (Array.isArray(v) ? v : [v]).forEach((c) => add(field.optionsSource!.listId, c));
    if (Array.isArray(v)) field.location?.levels.forEach((lvl, i) => add(lvl.listId, v[i]));
  }
  for (const [listId, codes] of byList)
    await db.query(`SELECT id FROM master_items WHERE list_id = $1 AND code = ANY($2::text[]) FOR SHARE`, [listId, [...codes]]);
}

/* Every document id in the answers must be an upload of this application for that field. */
async function checkDocuments(db: Db, app: AppRow, schema: FormSchema, answers: Answers): Promise<Record<string, string>> {
  const errors: Record<string, string> = {};
  const fileFields = locatedFields(schema).filter((x) => FILE_TYPES.includes(x.field.type));
  if (!fileFields.length) return errors;
  const docs = await rows<{ id: string; field_key: string }>(`SELECT id, field_key FROM application_documents WHERE application_id = $1`, [app.id], db);
  for (const { field } of fileFields) {
    const ids = answers[field.key];
    if (!Array.isArray(ids)) continue;
    if ((ids as string[]).some((id) => !docs.some((d) => d.id === id && d.field_key === field.key))) errors[field.key] = `${field.label}: upload the file again`;
  }
  return errors;
}

async function ctxFor(db: Db, l: Loaded, schema: FormSchema) {
  return { today: todayFor(l.form), masters: await mastersFor(db, schema) };
}

const answersBody = z.record(z.string().max(60), z.unknown()).refine((o) => Object.keys(o).length <= 400, 'Too many answers');
const fail422 = (errors: Record<string, string>, message = 'Please correct the highlighted answers') =>
  AppError.validation(Object.entries(errors).map(([k, m]) => ({ field: `answers.${k}`, message: m })), message);

async function save(db: TxClient, l: Loaded, app: AppRow, input: Record<string, unknown>, scope: 'patch' | { pageId: string }, currentPageId: string | null | undefined) {
  const v = await versionById(db, app.version_id);
  await lockReferencedItems(db, v.schema, { ...app.answers, ...input });
  const ctx = await ctxFor(db, l, v.schema);
  const page = scope !== 'patch' ? v.schema.pages.find((p) => p.id === scope.pageId) : null;
  if (scope !== 'patch' && !page) throw AppError.notFound('Page not found');
  const r = checkAnswers(v.schema, input, { ctx, stored: app.answers, scope: scope === 'patch' ? { kind: 'patch' } : { kind: 'pages', pageIds: [scope.pageId] } });
  if (r.unknown.length) throw AppError.validation(r.unknown.map((k) => ({ field: `answers.${k}`, message: 'Unknown field' })), 'The answers contain fields this form does not have');
  const docErrors = await checkDocuments(db, app, v.schema, r.answers);
  for (const [k, m] of Object.entries(docErrors)) {
    r.errors[k] = m;
    if (app.answers[k] !== undefined) r.answers[k] = app.answers[k]!;
    else delete r.answers[k];
  }
  if (scope !== 'patch' && Object.keys(r.errors).length) throw fail422(r.errors);
  const progress = progressOf(v.schema, r.answers, ctx);
  const pageId = currentPageId && v.schema.pages.some((p) => p.id === currentPageId) ? currentPageId : app.current_page_id;
  const updated = (await one<AppRow>(
    `UPDATE applications SET answers = $2, progress = $3, progress_percent = $4, answered_count = $5, current_page_id = $6,
       revision = revision + 1, last_activity_at = now(), reminder_sent_at = NULL WHERE id = $1 RETURNING ${APP_COLUMNS}`,
    [app.id, JSON.stringify(r.answers), JSON.stringify(progress), progress.percent, progress.answered, pageId],
    db,
  ))!;
  return { updated, errors: r.errors, progress };
}

const saveBody = z.object({ answers: answersBody.default({}), revision: z.number().int().min(1), currentPageId: z.string().max(40).nullable().optional() }).strict();

function staleReply(app: AppRow) {
  return AppError.conflict('Your application was changed in another window. The latest version has been loaded.', ERROR_CODES.STALE_REVISION, {
    revision: app.revision,
    answers: app.answers,
    progressPercent: app.progress_percent,
  });
}

/* Autosave: only well-formed answers are kept (the others are reported, not stored); required fields are not checked yet. */
api.patch('/public/p/:projectSlug/:formSlug/application', { auth: 'public-form', summary: 'Save draft answers (autosave)', params: formParams, body: saveBody }, async ({ db, target, req, body }) => {
  const l = await load(db, target);
  const { app } = await requireApplication(db, req, l, true);
  if (app.status !== 'DRAFT') throw AppError.conflict('This application has been submitted.', 'ALREADY_SUBMITTED');
  if (!canWrite(l, app)) throw closedError(l);
  if (body.revision !== app.revision) throw staleReply(app);
  const { updated, errors, progress } = await save(db, l, app, body.answers, 'patch', body.currentPageId);
  return ok({ revision: updated.revision, answers: updated.answers, errors, progress, progressPercent: progress.percent, savedAt: updated.updated_at }, 'Saved');
});

/* Save & continue: the page's answers, with its required fields. */
api.post(
  '/public/p/:projectSlug/:formSlug/application/pages/:pageId',
  { auth: 'public-form', summary: 'Save and check one page', params: formParams.extend({ pageId: z.string().max(40) }), body: saveBody },
  async ({ db, target, req, body, params }) => {
    const l = await load(db, target);
    const { app } = await requireApplication(db, req, l, true);
    if (app.status !== 'DRAFT') throw AppError.conflict('This application has been submitted.', 'ALREADY_SUBMITTED');
    if (!canWrite(l, app)) throw closedError(l);
    if (body.revision !== app.revision) throw staleReply(app);
    const { updated, progress } = await save(db, l, app, body.answers, { pageId: params.pageId }, body.currentPageId);
    return ok({ revision: updated.revision, answers: updated.answers, errors: {}, progress, progressPercent: progress.percent, savedAt: updated.updated_at }, 'Page saved');
  },
);

/* ----------------------------------------------------------------------------------------------------- documents */

api.post(
  '/public/p/:projectSlug/:formSlug/application/files',
  { auth: 'public-form', summary: 'Upload a file for a file, image or signature field', params: formParams, multipart: { receive: singleFile(), description: 'file + fieldKey' }, status: 201 },
  async ({ db, target, req }) => {
    const l = await load(db, target);
    const { app } = await requireApplication(db, req, l, true);
    const editable = app.status === 'DRAFT' ? canWrite(l, app) : l.form.allow_edit_after_submit && l.availability.state === 'OPEN';
    if (!editable) throw closedError(l);
    const file = uploadedFile(req);
    const fieldKey = String((req.body as Record<string, unknown> | undefined)?.fieldKey ?? '');
    if (!file) throw AppError.validation([{ field: 'file', message: 'Choose a file' }]);
    const v = await versionById(db, app.version_id);
    const field = locatedFields(v.schema).find((x) => x.field.key === fieldKey)?.field;
    if (!field || !FILE_TYPES.includes(field.type)) throw AppError.validation([{ field: 'fieldKey', message: 'Unknown file field' }]);
    const allowed = field.type === 'file' ? (field.validation?.fileTypes ?? DEFAULT_FILE_KINDS) : field.type === 'signature' ? ['png'] : (field.validation?.fileTypes ?? IMAGE_KINDS);
    const maxMb = Math.min(field.validation?.maxSizeMb ?? 5, config.uploads.maxMb);
    if (file.size > maxMb * 1024 * 1024) throw AppError.validation([{ field: 'file', message: `The file is larger than ${maxMb} MB` }]);
    const data = await readUpload(file);
    const type = detectFileType(data, file.originalname || 'file');
    if (!type || !allowed.includes(type.kind))
      throw AppError.validation([{ field: 'file', message: `Allowed file types: ${allowed.map((k) => k.toUpperCase()).join(', ')}` }]);
    const maxFiles = field.type === 'signature' ? 1 : (field.validation?.maxFiles ?? (field.multiple ? 10 : 1));
    const count = (await one<{ n: number }>(`SELECT count(*) AS n FROM application_documents WHERE application_id = $1 AND field_key = $2`, [app.id, field.key], db))!.n;
    if (count >= maxFiles * 3) throw AppError.validation([{ field: 'file', message: 'Too many uploads for this field. Remove a file first.' }]);
    await scanUpload(data, 'file');
    if (l.project.max_storage_mb && l.project.storage_bytes + data.length > l.project.max_storage_mb * 1024 * 1024)
      throw AppError.conflict('The storage limit of this project is reached. Please contact the organisers.', ERROR_CODES.LIMIT_REACHED);
    const key = storage.applicationKey(l.project.id, app.id, type.ext);
    await storage.write(key, data, type.mime);
    try {
      const doc = (await one<{ id: string }>(
        `INSERT INTO application_documents (project_id, application_id, field_key, storage_key, original_name, mime_type, size_bytes, sha256)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [l.project.id, app.id, field.key, key, (file.originalname || `file.${type.ext}`).slice(0, 255), type.mime, data.length, crypto.createHash('sha256').update(data).digest('hex')],
        db,
      ))!;
      await db.query(`UPDATE projects SET storage_bytes = storage_bytes + $2 WHERE id = $1`, [l.project.id, data.length]);
      return created({ id: doc.id, fieldKey: field.key, name: file.originalname, size: data.length, mime: type.mime }, 'File uploaded');
    } catch (err) {
      await storage.remove(key).catch(() => undefined);
      throw err;
    }
  },
);

const docParams = formParams.extend({ docId: uuid() });

api.get('/public/p/:projectSlug/:formSlug/application/files/:docId', { auth: 'public-form', summary: 'A short-lived link to one of my files', params: docParams }, async ({ db, target, req, params }) => {
  const l = await load(db, target);
  const { app } = await requireApplication(db, req, l);
  const doc = await one<{ id: string }>(`SELECT id FROM application_documents WHERE id = $1 AND application_id = $2`, [params.docId, app.id], db);
  if (!doc) throw AppError.notFound('File not found');
  return ok({ url: `/api/v1/files/${signFileLink({ kind: 'doc', id: doc.id, pid: l.project.id })}` });
});

api.delete('/public/p/:projectSlug/:formSlug/application/files/:docId', { auth: 'public-form', summary: 'Remove one of my files (draft only)', params: docParams }, async ({ db, target, req, params }) => {
  const l = await load(db, target);
  const { app } = await requireApplication(db, req, l, true);
  if (app.status !== 'DRAFT' || !canWrite(l, app)) throw closedError(l);
  const doc = await one<{ id: string; field_key: string; storage_key: string; size_bytes: number }>(
    `DELETE FROM application_documents WHERE id = $1 AND application_id = $2 RETURNING id, field_key, storage_key, size_bytes`,
    [params.docId, app.id],
    db,
  );
  if (!doc) throw AppError.notFound('File not found');
  const ids = app.answers[doc.field_key];
  if (Array.isArray(ids)) {
    const rest = (ids as string[]).filter((x) => x !== doc.id);
    const answers = { ...app.answers };
    if (rest.length) answers[doc.field_key] = rest;
    else delete answers[doc.field_key];
    await db.query(`UPDATE applications SET answers = $2, revision = revision + 1 WHERE id = $1`, [app.id, JSON.stringify(answers)]);
  }
  await db.query(`UPDATE projects SET storage_bytes = greatest(0, storage_bytes - $2) WHERE id = $1`, [l.project.id, doc.size_bytes]);
  db.afterCommit(() => storage.remove(doc.storage_key));
  const after = await one<{ revision: number }>(`SELECT revision FROM applications WHERE id = $1`, [app.id], db);
  return ok({ revision: after!.revision }, 'File removed');
});

/* ------------------------------------------------------------------------------------------------------- submit */

const normalisedUnique = (v: unknown) => (typeof v === 'string' ? v.trim().toLowerCase() : String(v));

/*
 * The final submission, in one transaction under the form's row lock: ownership, availability (schedule, pause, grace),
 * the hard cap and project limit (atomic: the form row is locked, its counter updated in the same transaction), the whole
 * applicable schema as the rules are now, uploaded files, uniqueness (an advisory lock per value) and eligibility. A
 * second submit of the same application answers with the same receipt (idempotent).
 */
api.post(
  '/public/p/:projectSlug/:formSlug/application/submit',
  { auth: 'public-form', summary: 'Submit the application (final)', params: formParams, body: z.object({ idempotencyKey: z.string().min(8).max(80).optional(), revision: z.number().int().min(1).optional() }).strict() },
  async ({ db, target, req, body }) => {
    const l = await load(db, target, true);
    const { app, owner } = await requireApplication(db, req, l, true);
    if (app.status === 'SUBMITTED')
      return ok({ number: app.application_number, submittedAt: app.submitted_at, status: app.status, alreadySubmitted: true }, 'Already submitted');
    if (!canWrite(l, app)) throw closedError(l);
    if (body.revision !== undefined && body.revision !== app.revision) throw staleReply(app);
    if (l.project.max_submissions) {
      await lockKey(db, `project-submissions:${l.project.id}`);
      const n = (await one<{ n: number }>(`SELECT count(*) AS n FROM applications WHERE project_id = $1 AND status = 'SUBMITTED'`, [l.project.id], db))!.n;
      if (n >= l.project.max_submissions) throw AppError.conflict('This project has reached its submission limit.', ERROR_CODES.LIMIT_REACHED);
    }
    const v = await versionById(db, app.version_id);
    /* The master items the answers use stay as they are until this commits (a deletion waits, then sees the application). */
    await lockReferencedItems(db, v.schema, app.answers);
    const ctx = await ctxFor(db, l, v.schema);
    const r = checkAnswers(v.schema, {}, { ctx, stored: app.answers, scope: { kind: 'all' } });
    Object.assign(r.errors, await checkDocuments(db, app, v.schema, r.answers));
    if (r.errors._eligibility) throw AppError.validation([{ field: 'answers._eligibility', message: r.errors._eligibility }], r.errors._eligibility);
    for (const { field } of locatedFields(v.schema)) {
      const scope = field.validation?.unique;
      const value = r.answers[field.key];
      if (!scope || value === undefined || value === null || value === '' || r.errors[field.key]) continue;
      const norm = normalisedUnique(value);
      await lockKey(db, `unique:${l.project.id}:${scope === 'form' ? l.form.id : '*'}:${field.key}:${norm}`);
      const taken = await one(
        `SELECT 1 FROM applications WHERE project_id = $1 AND status = 'SUBMITTED' AND id <> $2 AND ($3::uuid IS NULL OR form_id = $3)
           AND lower(answers ->> $4) = $5 LIMIT 1`,
        [l.project.id, app.id, scope === 'form' ? l.form.id : null, field.key, norm],
        db,
      );
      if (taken) r.errors[field.key] = field.validation?.message || `${field.label}: this value has already been used in another application`;
    }
    if (Object.keys(r.errors).length) throw fail422(r.errors, 'Your application is not complete');
    await db.query(`UPDATE forms SET submitted_count = submitted_count + 1 WHERE id = $1`, [l.form.id]);
    /* One sequence per project: numbers never repeat across the project's forms (the row lock is held only to commit). */
    const seq = (await one<{ n: number }>(`UPDATE projects SET next_application_seq = next_application_seq + 1 WHERE id = $1 RETURNING next_application_seq - 1 AS n`, [l.project.id], db))!.n;
    const number = `${l.form.application_prefix}-${String(seq).padStart(6, '0')}`;
    const answers: Answers = { ...r.answers };
    for (const { field } of locatedFields(v.schema)) if (field.type === 'generated_id') answers[field.key] = number;
    const progress = progressOf(v.schema, answers, ctx);
    const done = (await one<AppRow>(
      `UPDATE applications SET status = 'SUBMITTED', application_number = $2, submitted_at = now(), answers = $3, progress = $4,
         progress_percent = $5, answered_count = $6, submit_key = $7, answer_labels = $8, revision = revision + 1, last_activity_at = now()
       WHERE id = $1 RETURNING ${APP_COLUMNS}`,
      [app.id, number, JSON.stringify(answers), JSON.stringify(progress), progress.percent, progress.answered, body.idempotencyKey ?? null, JSON.stringify(labelSnapshot(v.schema, answers, ctx.masters))],
      db,
    ))!;
    await db.query(
      `INSERT INTO application_history (project_id, application_id, kind, actor_kind, actor_id, actor_label) VALUES ($1, $2, 'SUBMITTED', 'CANDIDATE', $3, $4)`,
      [l.project.id, app.id, owner.candidate?.id ?? null, owner.candidate?.email ?? owner.candidate?.mobile ?? 'Anonymous'],
    );
    const contact = owner.candidate?.email ?? emailAnswer(v.schema, answers);
    await notify(db, {
      projectId: l.project.id,
      formId: l.form.id,
      event: 'SUBMITTED',
      dedupeKey: `SUBMITTED:${app.id}`,
      candidateEmail: contact,
      vars: baseVars(l, { candidateName: owner.candidate?.name ?? nameAnswer(answers), candidateEmail: contact, number, submittedAt: done.submitted_at }),
    });
    await audit(db, req, { projectId: l.project.id, action: 'application.submitted', resource: 'application', resourceId: app.id, actor: { kind: 'CANDIDATE', id: owner.candidate?.id ?? null }, details: { formId: l.form.id, number, version: v.version_no } });
    return ok({ number, submittedAt: done.submitted_at, status: 'SUBMITTED', alreadySubmitted: false, message: l.form.messages.success ?? null }, 'Application submitted');
  },
);

/* The first e-mail answer, for the receipt of an anonymous application. */
function emailAnswer(schema: FormSchema, answers: Answers): string | null {
  const f = locatedFields(schema).find((x) => x.field.type === 'email' && typeof answers[x.field.key] === 'string');
  return f ? (answers[f.field.key] as string) : null;
}
const nameAnswer = (answers: Answers) => (typeof answers.full_name === 'string' ? answers.full_name : typeof answers.name === 'string' ? answers.name : null);

/* Editing after submission, where the form allows it: the changed answers are checked, the whole form is checked again, history kept. */
api.put(
  '/public/p/:projectSlug/:formSlug/application/submitted',
  { auth: 'public-form', summary: 'Change a submitted application (only when the form allows it)', params: formParams, body: z.object({ answers: answersBody, revision: z.number().int().min(1) }).strict() },
  async ({ db, target, req, body }) => {
    const l = await load(db, target, true);
    const { app, owner } = await requireApplication(db, req, l, true);
    if (app.status !== 'SUBMITTED') throw AppError.conflict('This application is not submitted yet.');
    if (!l.form.allow_edit_after_submit || l.availability.state !== 'OPEN') throw AppError.forbidden('Submitted applications of this form cannot be changed.');
    if (body.revision !== app.revision) throw staleReply(app);
    const v = await versionById(db, app.version_id);
    await lockReferencedItems(db, v.schema, { ...app.answers, ...body.answers });
    const ctx = await ctxFor(db, l, v.schema);
    const patch = checkAnswers(v.schema, body.answers, { ctx, stored: app.answers, scope: { kind: 'patch' } });
    if (patch.unknown.length) throw AppError.validation(patch.unknown.map((k) => ({ field: `answers.${k}`, message: 'Unknown field' })));
    const full = checkAnswers(v.schema, {}, { ctx, stored: patch.answers, scope: { kind: 'all' } });
    Object.assign(full.errors, patch.errors, await checkDocuments(db, app, v.schema, full.answers));
    if (Object.keys(full.errors).length) throw fail422(full.errors);
    for (const { field } of locatedFields(v.schema)) if (field.type === 'generated_id') full.answers[field.key] = app.application_number!;
    const changes = Object.keys({ ...app.answers, ...full.answers })
      .filter((k) => JSON.stringify(app.answers[k] ?? null) !== JSON.stringify(full.answers[k] ?? null))
      .map((k) => ({ key: k }));
    const progress = progressOf(v.schema, full.answers, ctx);
    const prior = await one<{ answer_labels: Record<string, string> | null }>(`SELECT answer_labels FROM applications WHERE id = $1`, [app.id], db);
    const fresh = labelSnapshot(v.schema, full.answers, ctx.masters);
    const snapshot = { ...(prior?.answer_labels ?? {}) };
    for (const c of changes) {
      if (fresh[c.key] !== undefined) snapshot[c.key] = fresh[c.key]!;
      else delete snapshot[c.key];
    }
    const updated = (await one<AppRow>(
      `UPDATE applications SET answers = $2, progress = $3, progress_percent = $4, answered_count = $5, answer_labels = $6, revision = revision + 1, last_activity_at = now() WHERE id = $1 RETURNING ${APP_COLUMNS}`,
      [app.id, JSON.stringify(full.answers), JSON.stringify(progress), progress.percent, progress.answered, JSON.stringify(snapshot)],
      db,
    ))!;
    if (changes.length)
      await db.query(
        `INSERT INTO application_history (project_id, application_id, kind, changes, actor_kind, actor_id, actor_label) VALUES ($1, $2, 'EDITED', $3, 'CANDIDATE', $4, $5)`,
        [l.project.id, app.id, JSON.stringify(changes), owner.candidate?.id ?? null, owner.candidate?.email ?? 'Anonymous'],
      );
    await audit(db, req, { projectId: l.project.id, action: 'application.edited_by_candidate', resource: 'application', resourceId: app.id, actor: { kind: 'CANDIDATE', id: owner.candidate?.id ?? null }, details: { fields: changes.map((c) => c.key) } });
    return ok({ revision: updated.revision, answers: updated.answers }, 'Changes saved');
  },
);

/* Anonymous drafts: e-mail a resume link. The token is rotated (the old one stops working); the new one is in the link only. */
api.post(
  '/public/p/:projectSlug/:formSlug/application/resume-link',
  { auth: 'public-form', limited: true, summary: 'E-mail me a link to continue this draft', params: formParams, body: z.object({ email }).strict() },
  async ({ db, target, req, body }) => {
    const l = await load(db, target);
    requireMode(l, 'ANONYMOUS');
    const { app } = await requireApplication(db, req, l, true);
    if (app.status !== 'DRAFT') throw AppError.conflict('This application has been submitted.');
    const token = newOneTimeToken();
    await db.query(`UPDATE applications SET resume_token_hash = $2, resume_expires_at = now() + make_interval(days => $3) WHERE id = $1`, [app.id, hashOneTime(token), config.resumeTokenDays]);
    const url = `${formLink(l.project.slug, l.form.slug)}#resume=${token}`;
    db.afterCommit(() => sendMail(systemMail.resumeLink(body.email, l.project.name, l.form.name, url)));
    return ok({ resumeToken: token }, 'We have e-mailed you a link to continue');
  },
);
