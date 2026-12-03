import { OpenAPIRegistry, OpenApiGeneratorV3 } from '@asteasolutions/zod-to-openapi';
import type { Express } from 'express';
import swaggerUi from 'swagger-ui-express';
import { z } from 'zod';
import { config } from './config';
import type { Endpoint } from './http/api';
import { apis } from './routes';

/* The documentation of every endpoint, made from its declaration (http/api.ts): /api/docs, and as JSON /api/openapi.json. */
const WHO: Record<Endpoint['auth'], string> = {
  public: 'Public.',
  'public-form': 'Public: the published form the path resolves to (candidate token or resume token where needed).',
  platform: 'A Super Admin.',
  'staff-identity': 'A signed-in staff user (no project needed).',
  staff: 'A member of the session’s active project.',
};

const failure = z.object({
  success: z.literal(false),
  status: z.number().int(),
  message: z.string(),
  data: z.null(),
  error: z.object({
    code: z.string(),
    requestId: z.string(),
    details: z.array(z.object({ field: z.string().optional(), message: z.string() })).optional(),
    info: z.any().optional(),
  }),
});

const answer = (e: Endpoint) => {
  if (e.file) return { [e.file]: { schema: z.string().openapi({ type: 'string', format: 'binary' }) } };
  return {
    'application/json': {
      schema: z.object({ success: z.literal(true), status: z.number().int(), message: z.string(), data: z.any().openapi({ description: e.returns ?? '' }) }),
    },
  };
};

export function openApiDocument() {
  const registry = new OpenAPIRegistry();
  for (const name of ['platform', 'staff', 'candidate'] as const)
    registry.registerComponent('securitySchemes', name, { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' });
  for (const e of apis().flatMap((a) => a.endpoints)) {
    const errors: [string, string][] = [];
    if (e.auth !== 'public' && e.auth !== 'public-form') errors.push(['401', 'Not signed in, or the session ended']);
    if (e.auth === 'staff') errors.push(['403', `Missing permission${e.permission ? `: ${[e.permission].flat().join(', ')}` : ''}`]);
    if (e.params) errors.push(['404', e.notFound ?? 'Not found (also for records of another project)']);
    if (e.query || e.body || e.multipart) errors.push(['422', 'One message per wrong field']);
    if (e.limited) errors.push(['429', 'Too many requests']);
    const security: Record<string, string[]>[] = e.auth.startsWith('platform') ? [{ platform: [] }] : e.auth.startsWith('staff') ? [{ staff: [] }] : e.auth === 'public-form' ? [{ candidate: [] }, {}] : [];
    registry.registerPath({
      method: e.method,
      path: e.path.replace(/:([A-Za-z]+)/g, '{$1}'),
      tags: [e.tag],
      summary: e.summary,
      description: `${WHO[e.auth]}${e.permission ? ` Permission: ${[e.permission].flat().join(' + ')}.` : ''}${e.anyPermission ? ` One of: ${e.anyPermission.join(', ')}.` : ''}`,
      security,
      request: {
        ...(e.params ? { params: e.params as z.AnyZodObject } : {}),
        ...(e.query ? { query: e.query as z.AnyZodObject } : {}),
        ...(e.body ? { body: { content: { 'application/json': { schema: e.body } } } } : {}),
        ...(e.multipart
          ? { body: { description: e.multipart.description, content: { 'multipart/form-data': { schema: z.record(z.string().openapi({ format: 'binary' })) } } } }
          : {}),
      },
      responses: {
        [e.status ?? 200]: { description: e.returns ?? 'Done', content: answer(e) },
        ...Object.fromEntries(errors.map(([status, description]) => [status, { description, content: { 'application/json': { schema: failure } } }])),
      },
    });
  }
  return new OpenApiGeneratorV3(registry.definitions).generateDocument({
    openapi: '3.0.3',
    info: { title: 'Forms Platform API', version: '2.0.0' },
    servers: [{ url: config.apiPrefix }],
  });
}

export function mountDocs(app: Express): void {
  let document: ReturnType<typeof openApiDocument> | null = null;
  const get = () => (document ??= openApiDocument());
  app.get('/api/openapi.json', (_req, res) => {
    res.json(get());
  });
  app.use('/api/docs', swaggerUi.serve, swaggerUi.setup(undefined, { swaggerOptions: { url: '/api/openapi.json' } }));
}
