import { extendZodWithOpenApi } from '@asteasolutions/zod-to-openapi';
import { Router, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import { config } from '../config';
import { transaction, withSystem, withTenant, type TxClient } from '../db/pool';
import {
  claimsOf,
  loadPlatformAdmin,
  loadStaffContext,
  loadStaffUser,
  type PlatformAdmin,
  type StaffContext,
  type StaffUser,
} from './auth';
import { AppError, ERROR_CODES, type FieldError } from './errors';
import { handle, limiter, zodDetails } from './middleware';
import { sendReply, type Reply } from './respond';
import { blockedByPlan, requireFeature } from '../subscriptions/plans';

extendZodWithOpenApi(z);

/*
 * Every endpoint is declared once: who may call it, which permission it needs, what it accepts, and its handler. The same
 * declaration makes the route and its documentation (openapi.ts).
 *
 * Order: rate limit → token → multipart → params (a malformed id is a record that does not exist: 404) → query and body
 * (422, every problem at once) → one database transaction in the caller's context (identity, session, membership,
 * project status and permission checked inside it) → handler → commit → answer.
 *
 * Contexts:
 *  public          a plain transaction: tenant tables look empty; the handler opens a tenant/system one when it must.
 *  public-form     the published form of :projectSlug[/:formSlug], resolved server-side; a tenant transaction of its project.
 *  platform        a Super Admin (bypass path, platform functions only).
 *  staff-identity  a signed-in staff user without a project (project selection, own password).
 *  staff           a member of the session's project, in a tenant transaction of that project.
 */
export type Auth = 'public' | 'public-form' | 'platform' | 'staff-identity' | 'staff';

export interface PublicTarget {
  projectId: string;
  formId: string;
  /* The path asked for was an old one: the canonical path to use. */
  redirectTo: string | null;
}

type Principal<A extends Auth> = A extends 'staff'
  ? { staff: StaffContext }
  : A extends 'staff-identity'
    ? { user: StaffUser }
    : A extends 'platform'
      ? { admin: PlatformAdmin }
      : A extends 'public-form'
        ? { target: PublicTarget }
        : object;

interface Spec<A extends Auth, P extends z.ZodTypeAny, Q extends z.ZodTypeAny, B extends z.ZodTypeAny> {
  auth: A;
  /* staff: every one of these permissions (deny by default). */
  permission?: string | string[];
  /* staff: at least one of these. */
  anyPermission?: string[];
  /* staff: a module of subscription plans (refused when the project's plan leaves it out). */
  feature?: string;
  /* staff: allowed while the user must still change a temporary password. */
  allowPasswordChange?: boolean;
  summary: string;
  returns?: string;
  params?: P;
  notFound?: string;
  query?: Q;
  body?: B;
  /* multipart/form-data, read by this handler before the checks. */
  multipart?: { receive: RequestHandler; description: string };
  /* The stricter limit of sign-in, sign-up, OTP and password requests. */
  limited?: boolean;
  status?: 200 | 201;
  /* The answer is a file, not JSON. */
  file?: string;
}

export type Context<A extends Auth, P, Q, B> = {
  req: Request;
  res: Response;
  params: P;
  query: Q;
  body: B;
  db: TxClient;
} & Principal<A>;

export interface Endpoint extends Spec<Auth, z.ZodTypeAny, z.ZodTypeAny, z.ZodTypeAny> {
  method: 'get' | 'post' | 'put' | 'patch' | 'delete';
  path: string;
  tag: string;
}

type Infer<T extends z.ZodTypeAny> = z.infer<T>;

/* One counter per client for all the sign-in, sign-up, OTP and password endpoints together. */
const authLimiter = limiter(config.rateLimit.authMax);

/* Set by the forms module: the published form a public path names (or null). */
let resolveTarget: ((projectSlug: string, formSlug: string | undefined) => Promise<PublicTarget | null>) | null = null;
export const setPublicResolver = (fn: typeof resolveTarget) => {
  resolveTarget = fn;
};

function checkPermissions(staff: StaffContext, spec: { permission?: string | string[]; anyPermission?: string[]; feature?: string }) {
  if (spec.feature) requireFeature(staff.plan, spec.feature);
  const all = spec.permission === undefined ? [] : Array.isArray(spec.permission) ? spec.permission : [spec.permission];
  const missing = all.filter((p) => !staff.access.can(p));
  /* Missing because the plan leaves the module out: say so (the member's roles would allow it). */
  for (const p of missing) {
    const planError = blockedByPlan(staff.plan, p);
    if (planError) throw planError;
  }
  if (missing.length) throw AppError.forbidden('You do not have permission to perform this action');
  if (spec.anyPermission?.length && !spec.anyPermission.some((p) => staff.access.can(p))) {
    const planError = spec.anyPermission.map((p) => blockedByPlan(staff.plan, p)).find(Boolean);
    throw planError ?? AppError.forbidden('You do not have permission to perform this action');
  }
}

export class Api {
  readonly router = Router();
  readonly endpoints: Endpoint[] = [];

  constructor(private readonly tag: string) {}

  get = this.add('get');
  post = this.add('post');
  put = this.add('put');
  patch = this.add('patch');
  delete = this.add('delete');

  private add(method: Endpoint['method']) {
    return <
      A extends Auth,
      P extends z.ZodTypeAny = z.ZodUndefined,
      Q extends z.ZodTypeAny = z.ZodUndefined,
      B extends z.ZodTypeAny = z.ZodUndefined,
    >(
      path: string,
      spec: Spec<A, P, Q, B>,
      handler: (c: Context<A, Infer<P>, Infer<Q>, Infer<B>>) => Promise<Reply>,
    ): void => {
      this.endpoints.push({ ...(spec as unknown as Spec<Auth, z.ZodTypeAny, z.ZodTypeAny, z.ZodTypeAny>), method, path, tag: this.tag });
      const run = handle(async (req, res) => {
        /* The token first: an unauthenticated caller learns nothing about ids or bodies. */
        const audience = spec.auth.startsWith('platform') ? 'platform' : spec.auth.startsWith('staff') ? 'staff' : null;
        const claims = audience ? claimsOf(req, audience as 'platform' | 'staff') : null;
        if (spec.multipart)
          await new Promise<void>((resolve, reject) => spec.multipart!.receive(req, res, (err?: unknown) => (err ? reject(err) : resolve())));

        const params = spec.params?.safeParse(req.params);
        if (params && !params.success) throw AppError.notFound(spec.notFound ?? 'Not found');
        const details: FieldError[] = [];
        const part = (name: 'query' | 'body', schema: z.ZodTypeAny | undefined): unknown => {
          if (!schema) return undefined;
          const result = schema.safeParse(req[name] ?? {});
          if (result.success) return result.data;
          details.push(...zodDetails(result.error.issues, name));
          return undefined;
        };
        const query = part('query', spec.query);
        const body = part('body', spec.body);
        if (details.length) throw AppError.validation(details);
        const base = { req, res, params: params?.data, query, body };

        let reply: Reply;
        if (spec.auth === 'public') {
          reply = await transaction((db) => handler({ ...base, db } as never));
        } else if (spec.auth === 'public-form') {
          const p = req.params as Record<string, string | undefined>;
          const target = resolveTarget && p.projectSlug ? await resolveTarget(p.projectSlug, p.formSlug) : null;
          if (!target) throw AppError.notFound('This form does not exist.');
          reply = await withTenant(target.projectId, (db) => handler({ ...base, db, target } as never));
        } else if (spec.auth === 'platform') {
          reply = await withSystem(async (db) => {
            const admin = await loadPlatformAdmin(db, claims!);
            return handler({ ...base, db, admin } as never);
          });
        } else if (spec.auth === 'staff-identity') {
          reply = await withSystem(async (db) => {
            const user = await loadStaffUser(db, claims!);
            return handler({ ...base, db, user } as never);
          });
        } else {
          if (!claims!.pid) throw AppError.unauthorized('Choose a project to continue.', 'PROJECT_REQUIRED');
          reply = await withTenant(claims!.pid, async (db) => {
            const user = await loadStaffUser(db, claims!);
            const staff = await loadStaffContext(db, claims!, user);
            if (staff.mustChangePassword && !spec.allowPasswordChange)
              throw AppError.forbidden('Change your temporary password to continue.', ERROR_CODES.PASSWORD_CHANGE_REQUIRED);
            checkPermissions(staff, spec);
            return handler({ ...base, db, staff } as never);
          });
        }
        await sendReply(res, reply);
      });
      this.router[method](path, ...(spec.limited ? [authLimiter] : []), run);
    };
  }
}
