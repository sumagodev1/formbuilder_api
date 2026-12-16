import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { env } from '../config/env';
import { AppError } from '../http/errors';

/*
 * Signed bearer tokens. Each audience has a key of its own derived from SESSION_SECRET, so a candidate's token is never
 * accepted by the staff API, a staff token never by the platform API, and so on. A token names a server-side session
 * (sid) that is looked up on every request: revoking the session, deactivating the account or project, or changing the
 * permissions takes effect at once. One-time tokens (invitations, resets, resume links) are random; the database keeps an
 * HMAC only.
 */
export type Audience = 'platform' | 'staff' | 'candidate';
const ISSUER = 'forms-platform';
const keyFor = (purpose: string) => crypto.createHmac('sha256', env.SESSION_SECRET).update(`forms:${purpose}`).digest();
const KEYS: Record<Audience, Buffer> = { platform: keyFor('platform'), staff: keyFor('staff'), candidate: keyFor('candidate') };
const ONE_TIME_KEY = keyFor('one-time');
const FILE_KEY = keyFor('file-link');

export interface SessionClaims {
  sub: string;
  sid: string;
  /* The project of a staff session, or the project of a candidate. */
  pid?: string;
  /* A candidate's session version (password change / deactivation ends older sessions). */
  sv?: number;
}

export function signToken(audience: Audience, claims: SessionClaims, hours: number): { token: string; expiresAt: string } {
  const seconds = Math.round(hours * 3600);
  const { sub, ...rest } = claims;
  const token = jwt.sign(rest, KEYS[audience], {
    algorithm: 'HS256',
    subject: sub,
    audience,
    issuer: ISSUER,
    expiresIn: seconds,
  });
  return { token, expiresAt: new Date(Date.now() + seconds * 1000).toISOString() };
}

export function readToken(audience: Audience, token: string): SessionClaims {
  try {
    const p = jwt.verify(token, KEYS[audience], { algorithms: ['HS256'], audience, issuer: ISSUER }) as jwt.JwtPayload;
    if (!p.sub || typeof p.sid !== 'string') throw new Error('incomplete');
    return {
      sub: p.sub,
      sid: p.sid,
      pid: typeof p.pid === 'string' ? p.pid : undefined,
      sv: typeof p.sv === 'number' ? p.sv : undefined,
    };
  } catch {
    throw AppError.unauthorized('Your session has expired. Please sign in again.');
  }
}

/*
 * The second step of a staff sign-in: the password was right, and the code of the authenticator app is still needed
 * (verify), or two-factor authentication must be set up first (setup). It is no session and opens nothing else; it
 * expires after a few minutes, and the account is checked again when it is used.
 */
export type MfaPurpose = 'verify' | 'setup';
const MFA_KEY = keyFor('staff-mfa');
export const MFA_TICKET_MINUTES = 10;

export function signMfaTicket(userId: string, purpose: MfaPurpose): { ticket: string; expiresAt: string } {
  const seconds = MFA_TICKET_MINUTES * 60;
  const ticket = jwt.sign({ purpose }, MFA_KEY, { algorithm: 'HS256', subject: userId, audience: 'staff-mfa', issuer: ISSUER, expiresIn: seconds });
  return { ticket, expiresAt: new Date(Date.now() + seconds * 1000).toISOString() };
}

/* The user of a ticket for this purpose; otherwise the sign-in starts again. */
export function readMfaTicket(ticket: string, purpose: MfaPurpose): string {
  try {
    const p = jwt.verify(ticket, MFA_KEY, { algorithms: ['HS256'], audience: 'staff-mfa', issuer: ISSUER }) as jwt.JwtPayload;
    if (!p.sub || p.purpose !== purpose) throw new Error('other purpose');
    return p.sub;
  } catch {
    throw AppError.unauthorized('Your sign-in has expired. Please sign in again.', 'MFA_EXPIRED');
  }
}

/* A one-time token (256 bits, URL-safe) and what the database keeps of it. */
export const newOneTimeToken = () => crypto.randomBytes(32).toString('base64url');
export const hashOneTime = (token: string) => crypto.createHmac('sha256', ONE_TIME_KEY).update(token).digest('hex');

export const hashOtp = (subject: string, otp: string) =>
  crypto.createHmac('sha256', ONE_TIME_KEY).update(`otp:${subject}:${otp}`).digest('hex');
export function otpMatches(subject: string, otp: string, stored: string | null): boolean {
  if (!stored) return false;
  const a = Buffer.from(hashOtp(subject, otp), 'hex');
  const b = Buffer.from(stored.trim(), 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
export const randomOtp = (digits = 6) => String(crypto.randomInt(0, 10 ** digits)).padStart(digits, '0');

/*
 * A short-lived link to one private file: the file's id, its project and an expiry, signed. Whoever holds the link may open
 * that one file until it expires (minutes); it never lists anything and cannot be changed to point at another file.
 */
export interface FileLink {
  kind: 'doc' | 'export';
  id: string;
  pid: string;
  exp: number;
}
export function signFileLink(link: Omit<FileLink, 'exp'>, minutes = 5): string {
  const body = Buffer.from(JSON.stringify({ ...link, exp: Math.floor(Date.now() / 1000) + minutes * 60 })).toString('base64url');
  const sig = crypto.createHmac('sha256', FILE_KEY).update(body).digest('base64url');
  return `${body}.${sig}`;
}
export function readFileLink(token: string): FileLink | null {
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const want = crypto.createHmac('sha256', FILE_KEY).update(body).digest();
  const got = Buffer.from(sig, 'base64url');
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
  try {
    const link = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as FileLink;
    if (typeof link.exp !== 'number' || link.exp < Date.now() / 1000) return null;
    if (!['doc', 'export'].includes(link.kind) || typeof link.id !== 'string' || typeof link.pid !== 'string') return null;
    return link;
  } catch {
    return null;
  }
}
