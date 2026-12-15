import { Router } from 'express';
import { one, withSystem, withTenant } from '../db/pool';
import { handle } from '../http/middleware';
import { fail } from '../http/respond';
import { readFileLink } from '../lib/tokens';
import { storage } from '../services/storage';

/*
 * Private files through short-lived signed links (lib/tokens.ts signFileLink): an uploaded document, or an export. The
 * link names one file of one project; it is checked against that project's rows (tenant transaction) and the key must lie
 * in that project's prefix. Public branding images are served by id from /assets (they are public by nature).
 */
const disposition = (name: string, inline: boolean) =>
  `${inline ? 'inline' : 'attachment'}; filename="${name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`;
const INLINE = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'];

export function filesRouter(): Router {
  const router = Router();
  router.get(
    '/files/:token',
    handle(async (req, res) => {
      const link = readFileLink(req.params.token ?? '');
      if (!link) return fail(res, 404, 'This link has expired. Open the file again.', 'NOT_FOUND');
      const file = await withTenant(link.pid, async (db) => {
        if (link.kind === 'doc')
          return one<{ storage_key: string; mime_type: string; name: string }>(
            `SELECT storage_key, mime_type, original_name AS name FROM application_documents WHERE id = $1`,
            [link.id],
            db,
          );
        return one<{ storage_key: string; mime_type: string; name: string }>(
          `SELECT e.storage_key,
                  CASE e.format WHEN 'CSV' THEN 'text/csv' WHEN 'PDF' THEN 'application/pdf' ELSE 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' END AS mime_type,
                  'applications-' || to_char(e.created_at, 'YYYYMMDD-HH24MI') || '.' || lower(e.format) AS name
           FROM export_jobs e WHERE e.id = $1 AND e.status = 'DONE' AND e.expires_at > now()`,
          [link.id],
          db,
        );
      });
      if (!file?.storage_key || !storage.ownedBy(file.storage_key, link.pid)) return fail(res, 404, 'File not found', 'NOT_FOUND');
      const stream = await storage.read(file.storage_key);
      res.setHeader('Content-Type', file.mime_type);
      /* An export is always downloaded (a PDF export too); an uploaded document of a kind the browser shows opens in it. */
      res.setHeader('Content-Disposition', disposition(file.name, link.kind === 'doc' && INLINE.includes(file.mime_type)));
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox");
      stream.on('error', () => res.destroy());
      stream.pipe(res);
    }),
  );
  router.get(
    '/assets/:id',
    handle(async (req, res) => {
      const id = req.params.id ?? '';
      if (!/^[0-9a-f-]{36}$/i.test(id)) return fail(res, 404, 'Not found', 'NOT_FOUND');
      const asset = await withSystem((db) =>
        one<{ storage_key: string; mime_type: string; project_id: string; kind: string; file_name: string | null }>(`SELECT storage_key, mime_type, project_id, kind, file_name FROM project_assets WHERE id = $1`, [id], db),
      );
      if (!asset || !storage.ownedBy(asset.storage_key, asset.project_id)) return fail(res, 404, 'Not found', 'NOT_FOUND');
      const stream = await storage.read(asset.storage_key);
      res.setHeader('Content-Type', asset.mime_type);
      /* Website documents (PDF) are downloaded under their own name, never shown inside the platform's origin. */
      if (asset.kind === 'DOCUMENT') res.setHeader('Content-Disposition', disposition(asset.file_name || 'document.pdf', false));
      res.setHeader('Cache-Control', 'public, max-age=86400, immutable');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      stream.on('error', () => res.destroy());
      stream.pipe(res);
    }),
  );
  return router;
}
