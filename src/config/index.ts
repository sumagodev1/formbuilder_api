import { env } from './env';
import { staticOtpFor } from './static-otp';

/* Settings derived from the environment, grouped by what they are for. Tests replace single values. */
export const config = {
  port: env.PORT,
  apiPrefix: '/api/v1',
  apiDocs: env.API_DOCS ? env.API_DOCS === 'true' : !env.isProduction,
  appUrl: env.APP_URL.replace(/\/+$/, ''),
  sessionHours: env.SESSION_HOURS,
  platformSessionHours: env.PLATFORM_SESSION_HOURS,
  candidateSessionHours: env.CANDIDATE_SESSION_HOURS,
  bcryptRounds: env.BCRYPT_ROUNDS,
  rateLimit: { windowMs: env.RATE_LIMIT_WINDOW_MS, max: env.RATE_LIMIT_MAX, authMax: env.AUTH_RATE_LIMIT_MAX },
  otp: {
    ttlSeconds: env.OTP_TTL_SECONDS,
    /* A new code at most once a minute. */
    resendSeconds: Math.min(60, env.OTP_TTL_SECONDS),
    maxAttempts: 5,
    /* The code on a developer's own machine (no message sent); null = a random code. */
    fixed: staticOtpFor(env.NODE_ENV, env.APP_URL, env.STATIC_OTP),
  },
  sms: {
    url: env.SMS_API_URL ?? null,
    authKey: env.SMS_AUTH_KEY,
    sender: env.SMS_SENDER,
    templateId: env.SMS_DLT_TEMPLATE_ID,
    route: env.SMS_ROUTE,
    country: env.SMS_COUNTRY,
    otpMessage: env.SMS_OTP_MESSAGE,
  },
  smtp: {
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    secure: env.SMTP_SECURE,
    user: env.SMTP_USER,
    pass: env.SMTP_PASS,
    from: env.SMTP_FROM ?? env.SMTP_USER,
    fromName: env.MAIL_FROM_NAME,
  },
  uploads: { maxMb: env.UPLOAD_MAX_MB, abandonedHours: env.ABANDONED_UPLOAD_HOURS },
  jobs: { enabled: env.JOBS_ENABLED && !env.isTest, intervalSeconds: env.JOBS_INTERVAL_SECONDS },
  exportTtlHours: env.EXPORT_TTL_HOURS,
  pdfFont: { regular: env.PDF_FONT_FILE, bold: env.PDF_FONT_BOLD_FILE },
  resumeTokenDays: env.RESUME_TOKEN_DAYS,
  invitationHours: 72,
  resetMinutes: 30,
  /* Failed sign-ins before an account is locked for lockMinutes. */
  lockout: { attempts: 8, lockMinutes: 15 },
};
