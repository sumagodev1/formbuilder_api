import type { Response } from 'express';
import type { FieldError } from './errors';

/* Paging of a list, plus anything a list adds. */
export interface PageMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  [extra: string]: unknown;
}

/*
 * What a handler answers. It is sent only after the request's transaction has committed, so a client is never told that
 * something was saved that a failing commit (e.g. a deferred constraint) rolled back.
 */
export type Reply =
  | { kind: 'json'; status: number; body: Record<string, unknown> }
  | { kind: 'custom'; send: (res: Response) => Promise<void> | void };

/* Every JSON answer has the same shape: { success, status, message, data, meta? }, or with `error` on a failure. */
export const ok = <T>(data: T, message = 'Data retrieved successfully', meta?: PageMeta): Reply => ({
  kind: 'json',
  status: 200,
  body: { success: true, status: 200, message, data, ...(meta ? { meta } : {}) },
});

export const created = <T>(data: T, message = 'Record created successfully'): Reply => ({
  kind: 'json',
  status: 201,
  body: { success: true, status: 201, message, data },
});

/* A file or stream, written after the commit. */
export const custom = (send: (res: Response) => Promise<void> | void): Reply => ({ kind: 'custom', send });

export async function sendReply(res: Response, reply: Reply): Promise<void> {
  if (reply.kind === 'json') {
    res.status(reply.status).json(reply.body);
    return;
  }
  await reply.send(res);
}

export function fail(res: Response, status: number, message: string, code: string, details?: FieldError[], extra?: unknown): void {
  res.status(status).json({
    success: false,
    status,
    message,
    data: null,
    error: {
      code,
      requestId: res.locals.requestId as string | undefined,
      ...(details?.length ? { details } : {}),
      ...(extra !== undefined ? { info: extra } : {}),
    },
  });
}
