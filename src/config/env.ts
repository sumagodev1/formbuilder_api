import path from 'node:path';
import dotenv from 'dotenv';
import { z } from 'zod';

/* The project folder (src/config or dist/config is two levels below it). */
export const projectRoot = path.resolve(__dirname, '..', '..');

const NODE_ENV = process.env.NODE_ENV ?? 'development';
/* .env.test for the test run, .env for everything else; variables already set in the process win. */
dotenv.config({ path: path.join(projectRoot, NODE_ENV === 'test' ? '.env.test' : '.env') });

/* An empty value (`SMTP_HOST=`) counts as not set. */
const blank = <T extends z.ZodTypeAny>(schema: T) => z.preprocess((v) => (v === '' ? undefined : v), schema);
const flag = (fallback: boolean) =>
  z.preprocess((v) => (v === undefined || v === '' ? fallback : v === true || v === 'true' || v === '1'), z.boolean());

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'staging', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(5101),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  /* Origins allowed to call the API (comma-separated). */
  CORS_ORIGINS: z.string().default('http://localhost:5176'),
  /* The platform's public base URL (forms.sumago.ai in production): public form links, invitation and reset links. */
  APP_URL: z.string().url().default('http://localhost:5176'),
  /* Reverse proxies in front of the server (for the client's IP address). */
  TRUST_PROXY: z.coerce.number().int().min(0).default(1),
  /* Default time zone of new projects and forms (times are stored in UTC). */
  APP_TIMEZONE: z.string().default('Asia/Kolkata'),
  API_DOCS: blank(z.enum(['true', 'false']).optional()),

  DB_HOST: z.string().min(1),
  DB_PORT: z.coerce.number().int().positive().default(5432),
  DB_USER: z.string().min(1),
  DB_PASSWORD: z.string().min(1),
  DB_NAME: z.string().min(1),
  /* The PostgreSQL schema of the platform's tables (created by the migrations). */
  DB_SCHEMA: z
    .string()
    .regex(/^[a-z_][a-z0-9_]{0,40}$/, 'DB_SCHEMA must be a plain lower-case identifier')
    .default('forms'),
  DB_SSL: flag(false),
  DB_POOL_MAX: z.coerce.number().int().positive().default(10),

  /* Signs the sessions and one-time tokens (separate keys are derived from it per purpose). */
  SESSION_SECRET: z.string().min(48, 'SESSION_SECRET must be at least 48 characters'),
  /*
   * Encrypts the two-factor (TOTP) secrets and keys the recovery codes. Optional: derived from SESSION_SECRET when not
   * set. Set it to rotate SESSION_SECRET without turning everyone's two-factor authentication off (it must never change).
   */
  MFA_ENCRYPTION_KEY: blank(z.string().min(32, 'MFA_ENCRYPTION_KEY must be at least 32 characters').optional()),
  SESSION_HOURS: z.coerce.number().positive().default(12),
  PLATFORM_SESSION_HOURS: z.coerce.number().positive().default(4),
  CANDIDATE_SESSION_HOURS: z.coerce.number().positive().default(24),
  BCRYPT_ROUNDS: z.coerce.number().int().min(4).max(15).default(12),

  RATE_LIMIT_WINDOW_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(15 * 60 * 1000),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(1200),
  /* Sign-in, sign-up, OTP and password requests per IP per window. */
  AUTH_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(40),

  OTP_TTL_SECONDS: z.coerce.number().int().min(30).max(1800).default(300),
  /* Local only: a fixed OTP (no e-mail or SMS), honoured only with NODE_ENV=development and APP_URL on localhost. */
  STATIC_OTP: blank(
    z
      .string()
      .regex(/^[0-9]{6}$/, 'STATIC_OTP must be 6 digits')
      .optional(),
  ),

  /* SMS gateway for mobile OTP (optional: without it OTP_MOBILE forms cannot be published). */
  SMS_API_URL: blank(z.string().url().optional()),
  SMS_AUTH_KEY: blank(z.string().optional()),
  SMS_SENDER: blank(z.string().optional()),
  SMS_DLT_TEMPLATE_ID: blank(z.string().optional()),
  SMS_ROUTE: z.string().default('4'),
  SMS_COUNTRY: z.string().default('91'),
  SMS_OTP_MESSAGE: z
    .string()
    .default('Your verification code is {otp}. It is valid for {minutes} minutes.')
    .refine((v) => v.includes('{otp}'), 'SMS_OTP_MESSAGE must contain {otp}'),

  /* E-mail. Without a host, development and test write e-mails to the log only; production refuses to start jobs. */
  SMTP_HOST: blank(z.string().optional()),
  SMTP_PORT: z.coerce.number().int().positive().default(587),
  SMTP_SECURE: flag(false),
  SMTP_USER: blank(z.string().optional()),
  SMTP_PASS: blank(z.string().optional()),
  SMTP_FROM: blank(z.string().optional()),
  MAIL_FROM_NAME: z.string().default('Forms Platform'),

  STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
  STORAGE_DIR: z.string().min(1).default('storage'),
  AWS_REGION: blank(z.string().optional()),
  AWS_BUCKET_NAME: blank(z.string().optional()),
  AWS_ACCESS_KEY_ID: blank(z.string().optional()),
  AWS_SECRET_ACCESS_KEY: blank(z.string().optional()),
  AWS_KEY_PREFIX: z.string().default(''),
  /* The largest upload of any field (each field may allow less). */
  UPLOAD_MAX_MB: z.coerce.number().int().min(1).max(100).default(25),
  /* Virus scanning of uploads with ClamAV (clamd), where available. */
  CLAMAV_HOST: blank(z.string().optional()),
  CLAMAV_PORT: z.coerce.number().int().positive().default(3310),
  CLAMAV_REQUIRED: flag(false),

  /* Safe limits of a form (the platform's hard maxima are 30 pages and 300 fields). */
  FORM_MAX_PAGES: z.coerce.number().int().min(1).max(30).default(30),
  FORM_MAX_FIELDS: z.coerce.number().int().min(1).max(300).default(300),

  /*
   * Subscription plans. Off (the default): no project expires, no plan takes a module away and no limit applies; the
   * console shows no plans. The plans, expiry dates and limits stay stored and apply again once this is switched on.
   */
  SUBSCRIPTIONS_ENABLED: flag(false),

  /* Background jobs (notifications, reminders, exports, clean-up) in this process. */
  JOBS_ENABLED: flag(true),
  JOBS_INTERVAL_SECONDS: z.coerce.number().int().min(5).max(3600).default(30),
  EXPORT_TTL_HOURS: z.coerce.number().int().min(1).max(720).default(24),
  /* PDF exports: a TrueType font covering Latin and the other scripts of the data (without one, Latin letters only). */
  PDF_FONT_FILE: blank(z.string().optional()),
  PDF_FONT_BOLD_FILE: blank(z.string().optional()),
  /* Uploads of a draft that no answer refers to are removed after this many hours. */
  ABANDONED_UPLOAD_HOURS: z.coerce.number().int().min(1).max(720).default(48),
  RESUME_TOKEN_DAYS: z.coerce.number().int().min(1).max(365).default(30),

  /* The first Super Admin, created by `npm run db:seed` when both are set; never overwritten. */
  PLATFORM_ADMIN_EMAIL: blank(z.string().email().optional()),
  PLATFORM_ADMIN_PASSWORD: blank(z.string().min(12).optional()),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid environment configuration:');
  for (const issue of parsed.error.issues) console.error(`  - ${issue.path.join('.')}: ${issue.message}`);
  process.exit(1);
}
const raw = parsed.data;
const stop = (message: string): never => {
  console.error(message);
  process.exit(1);
};
if (raw.STORAGE_DRIVER === 's3' && (!raw.AWS_REGION || !raw.AWS_BUCKET_NAME))
  stop('STORAGE_DRIVER=s3 needs AWS_REGION and AWS_BUCKET_NAME');
if (['staging', 'production'].includes(raw.NODE_ENV) && /CHANGE_ME/i.test(raw.SESSION_SECRET + raw.DB_PASSWORD))
  stop('Refusing to start with placeholder secrets from .env.example');

export const env = {
  ...raw,
  isProduction: raw.NODE_ENV === 'production',
  isTest: raw.NODE_ENV === 'test',
  isLocal: raw.NODE_ENV === 'development' || raw.NODE_ENV === 'test',
  corsOrigins: raw.CORS_ORIGINS.split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean),
} as const;
