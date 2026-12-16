import crypto from 'node:crypto';
import { env } from '../config/env';

/*
 * Two-factor authentication with an authenticator app (Google Authenticator and any app of RFC 6238): a 160-bit secret,
 * SHA-1, 6 digits, 30-second steps. A code is accepted for its step and the steps on either side (clock drift), never
 * twice (the last accepted step is kept). Secrets are stored AES-256-GCM encrypted; recovery codes as an HMAC only.
 */
const KEY = crypto
  .createHmac('sha256', env.MFA_ENCRYPTION_KEY ?? env.SESSION_SECRET)
  .update('forms:mfa')
  .digest();
const SEAL_KEY = crypto.createHmac('sha256', KEY).update('seal').digest();
const RECOVERY_KEY = crypto.createHmac('sha256', KEY).update('recovery').digest();

const STEP_SECONDS = 30;
const DIGITS = 6;
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function toBase32(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function fromBase32(text: string): Buffer {
  const clean = text.toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const c of clean) {
    const i = B32.indexOf(c);
    if (i < 0) throw new Error('not base32');
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export const newTotpSecret = () => crypto.randomBytes(20);

/* RFC 4226: the code of one counter value. */
export function hotp(secret: Buffer, counter: number): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', secret).update(msg).digest();
  const o = h[h.length - 1]! & 0xf;
  const n = ((h[o]! & 0x7f) << 24) | (h[o + 1]! << 16) | (h[o + 2]! << 8) | h[o + 3]!;
  return String(n % 10 ** DIGITS).padStart(DIGITS, '0');
}

export const timeStep = (ms = Date.now()) => Math.floor(ms / 1000 / STEP_SECONDS);

/* The step a 6-digit code belongs to (now, or one step before or after), if it is later than `after`; else null. */
export function matchTotp(secret: Buffer, code: string, after: number | null, now = Date.now()): number | null {
  const given = code.replace(/\s/g, '');
  if (!/^\d{6}$/.test(given)) return null;
  const t = timeStep(now);
  for (const step of [t - 1, t, t + 1]) {
    if (after !== null && step <= after) continue;
    if (crypto.timingSafeEqual(Buffer.from(hotp(secret, step)), Buffer.from(given))) return step;
  }
  return null;
}

/* What the authenticator app reads from the QR code. */
export const otpauthUrl = (secret: Buffer, account: string, issuer: string) =>
  `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?secret=${toBase32(secret)}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${DIGITS}&period=${STEP_SECONDS}`;

/* iv (12) | tag (16) | ciphertext */
export function sealSecret(secret: Buffer): Buffer {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', SEAL_KEY, iv);
  const body = Buffer.concat([c.update(secret), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]);
}

/* null when it cannot be opened (the key changed): the account's two-factor authentication must be reset. */
export function openSecret(sealed: Buffer | null): Buffer | null {
  if (!sealed || sealed.length < 29) return null;
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', SEAL_KEY, sealed.subarray(0, 12));
    d.setAuthTag(sealed.subarray(12, 28));
    return Buffer.concat([d.update(sealed.subarray(28)), d.final()]);
  } catch {
    return null;
  }
}

/* Recovery codes: 10 of XXXXX-XXXXX (50 bits each), from letters and digits that are not mistaken for one another. */
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const RECOVERY_CODE_COUNT = 10;
export function newRecoveryCodes(): string[] {
  return Array.from({ length: RECOVERY_CODE_COUNT }, () => {
    const chars = Array.from(crypto.randomBytes(10), (b) => CODE_ALPHABET[b & 31]).join('');
    return `${chars.slice(0, 5)}-${chars.slice(5)}`;
  });
}
/* As typed: case, spaces and dashes do not matter. */
export const normaliseRecoveryCode = (code: string) => code.toUpperCase().replace(/[\s-]/g, '');
export const looksLikeRecoveryCode = (code: string) => /^[A-Z0-9]{10}$/.test(normaliseRecoveryCode(code));
export const hashRecoveryCode = (userId: string, code: string) =>
  crypto.createHmac('sha256', RECOVERY_KEY).update(`${userId}:${normaliseRecoveryCode(code)}`).digest('hex');
