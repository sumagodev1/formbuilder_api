import type { Request } from 'express';
import type { Db } from '../db/pool';

/* Who did something. `label` is a snapshot of who they were (name / e-mail), kept even after the account is removed. */
export interface Actor {
  kind: 'PLATFORM' | 'STAFF' | 'CANDIDATE' | 'SYSTEM';
  id: string | null;
  label?: string | null;
}

export interface AuditEvent {
  projectId: string | null;
  action: string;
  resource: string;
  resourceId?: string | null;
  actor: Actor;
  /* Never passwords, tokens, codes, answers or file contents: ids, counts, names of fields, old/new settings only. */
  details?: Record<string, unknown>;
}

const SECRET_KEYS = /password|token|secret|otp|code_hash|answers/i;
/* Drops anything that looks like a secret, however a caller named it. */
function safeDetails(d: Record<string, unknown> | undefined): string | null {
  if (!d) return null;
  const clean = JSON.parse(
    JSON.stringify(d, (k, v) => (k && SECRET_KEYS.test(k) ? '[hidden]' : typeof v === 'string' && v.length > 500 ? `${v.slice(0, 500)}…` : v)),
  ) as Record<string, unknown>;
  return JSON.stringify(clean);
}

/* Written in the caller's transaction: the change and its record are kept, or neither is. */
export async function audit(db: Db, req: Request | null, e: AuditEvent): Promise<void> {
  await db.query(
    `INSERT INTO audit_logs (project_id, actor_kind, actor_id, actor_label, action, resource, resource_id, details, ip, user_agent, request_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      e.projectId,
      e.actor.kind,
      e.actor.id,
      e.actor.label?.slice(0, 300) ?? null,
      e.action,
      e.resource,
      e.resourceId ?? null,
      safeDetails(e.details),
      req?.ip ?? null,
      req?.header('user-agent')?.slice(0, 300) ?? null,
      (req?.res?.locals.requestId as string | undefined) ?? null,
    ],
  );
}

export const staffActor = (s: { id: string; name: string; email: string }): Actor => ({
  kind: 'STAFF',
  id: s.id,
  label: `${s.name} <${s.email}>`,
});
export const platformActor = (a: { id: string; name: string; email: string }): Actor => ({
  kind: 'PLATFORM',
  id: a.id,
  label: `${a.name} <${a.email}> (platform)`,
});
export const SYSTEM: Actor = { kind: 'SYSTEM', id: null, label: 'System' };

/*
 * Whether a field kept its value, for the list of what a change changed: null, undefined and '' are all empty, a number
 * and its text are the same (prices come back from the database as text), lists and objects compare by content.
 */
export function sameValue(a: unknown, b: unknown): boolean {
  const norm = (v: unknown): string => {
    if (v === null || v === undefined || v === '') return '';
    if (v instanceof Date) return v.toISOString();
    if (typeof v === 'number' || (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v))) return String(Number(v));
    if (typeof v === 'object') return JSON.stringify(v);
    return String(v);
  };
  return norm(a) === norm(b);
}
