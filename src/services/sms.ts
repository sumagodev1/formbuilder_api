import { config } from '../config';
import { env } from '../config/env';
import { AppError } from '../http/errors';
import { logger } from '../lib/logger';

/*
 * Mobile OTP through the SMS gateway (SMS_*). It is a provider of its own: an OTP_MOBILE form can be published only when
 * it is configured (smsConfigured). Tests keep messages in `testSms`; development without a gateway logs the code.
 */
export const testSms: { to: string; text: string }[] = [];
const TIMEOUT_MS = 10_000;

export const smsConfigured = () =>
  env.isLocal || !!(config.sms.url && config.sms.authKey && config.sms.sender && config.sms.templateId);

export const otpSmsText = (otp: string, ttlSeconds: number) =>
  config.sms.otpMessage
    .replace(/\{otp\}/g, otp)
    .replace(/\{seconds\}/g, String(ttlSeconds))
    .replace(/\{minutes\}/g, String(Math.max(1, Math.round(ttlSeconds / 60))));

/* Gateways of this family answer 200 even on failure, with JSON or a plain-text reason: the body decides. */
export function smsAccepted(status: number, body: string): boolean {
  if (status < 200 || status >= 300) return false;
  const text = body.trim();
  if (!text) return false;
  try {
    const json = JSON.parse(text) as { type?: unknown; status?: unknown };
    const verdict = String(json.type ?? json.status ?? '').toLowerCase();
    if (verdict) return verdict === 'success' || verdict === 'ok';
  } catch {
    /* plain text */
  }
  return !/error|fail|invalid|insufficient|denied|not\s+allowed|blocked|reject/i.test(text);
}

export async function sendOtpSms(mobile: string, otp: string): Promise<void> {
  const text = otpSmsText(otp, config.otp.ttlSeconds);
  if (env.isTest) {
    testSms.push({ to: mobile, text });
    return;
  }
  const masked = `XXXXXX${mobile.slice(-4)}`;
  if (config.otp.fixed) {
    logger.info({ mobile: masked }, 'OTP SMS not sent: the fixed local code is used (STATIC_OTP)');
    return;
  }
  const g = config.sms;
  if (!g.url || !g.authKey || !g.sender || !g.templateId) {
    if (env.NODE_ENV === 'development') {
      logger.warn({ mobile: masked, otp }, 'OTP SMS NOT sent: no SMS gateway configured (development only, logged instead)');
      return;
    }
    throw AppError.unavailable('The verification SMS could not be sent right now.', 'SMS_UNAVAILABLE');
  }
  const url = new URL(g.url);
  url.search = new URLSearchParams({
    authkey: g.authKey,
    mobiles: `${g.country}${mobile}`,
    message: text,
    sender: g.sender,
    route: g.route,
    DLT_TE_ID: g.templateId,
  }).toString();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal });
    const body = await res.text();
    if (!smsAccepted(res.status, body)) {
      logger.error({ mobile: masked, status: res.status }, 'SMS gateway refused the OTP message');
      throw AppError.unavailable('The verification SMS could not be sent right now.', 'SMS_UNAVAILABLE');
    }
  } catch (err) {
    if (err instanceof AppError) throw err;
    logger.error({ mobile: masked, err }, 'SMS gateway could not be reached');
    throw AppError.unavailable('The verification SMS could not be sent right now.', 'SMS_UNAVAILABLE');
  } finally {
    clearTimeout(timer);
  }
}
