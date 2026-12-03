import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { env, projectRoot } from '../config/env';

/*
 * Private object storage. Nothing is ever served directly: files are read through the API after an authorisation check,
 * or through a short-lived signed link to one file. Keys are tenant-scoped:
 *   projects/{projectId}/applications/{applicationId}/{uuid}.{ext}   candidates' uploads
 *   projects/{projectId}/branding/{uuid}.{ext}                       logos, favicons, banners
 *   projects/{projectId}/exports/{jobId}.{ext}                       export files (expire)
 * STORAGE_DRIVER=local keeps files under STORAGE_DIR (every key is resolved and checked to stay inside it);
 * STORAGE_DRIVER=s3 keeps them in the private bucket AWS_BUCKET_NAME under AWS_KEY_PREFIX, encrypted at rest (SSE-S3).
 */
export const storageRoot = () => path.resolve(projectRoot, env.STORAGE_DIR);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const segment = (id: string) => {
  if (!UUID_RE.test(id)) throw new Error('Invalid storage id');
  return id.toLowerCase();
};
const ext = (e: string) => {
  if (!/^[a-z0-9]{1,5}$/.test(e)) throw new Error('Invalid extension');
  return e;
};

export function resolveKey(key: string): string {
  const root = storageRoot();
  const full = path.resolve(root, ...key.split('/'));
  if (full !== root && !full.startsWith(root + path.sep)) throw new Error('Storage key escapes the storage root');
  return full;
}

interface StorageDriver {
  write(key: string, data: Buffer, contentType: string): Promise<void>;
  remove(key: string): Promise<void>;
  exists(key: string): Promise<boolean>;
  read(key: string): Promise<Readable>;
}

const localDriver: StorageDriver = {
  async write(key, data) {
    const full = resolveKey(key);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, data, { mode: 0o600 });
  },
  async remove(key) {
    await fs.rm(resolveKey(key), { force: true });
  },
  exists: (key) =>
    fs.access(resolveKey(key)).then(
      () => true,
      () => false,
    ),
  read: async (key) => createReadStream(resolveKey(key)),
};

function s3Key(key: string): string {
  const segs = key.split('/');
  if (!key || segs.some((s) => !s || s === '.' || s === '..')) throw new Error('Invalid storage key');
  const prefix = env.AWS_KEY_PREFIX.replace(/^\/+|\/+$/g, '');
  return prefix ? `${prefix}/${key}` : key;
}

function s3Driver(): StorageDriver {
  const client = new S3Client({
    region: env.AWS_REGION,
    ...(env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY
      ? { credentials: { accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY } }
      : {}),
  });
  const Bucket = env.AWS_BUCKET_NAME!;
  return {
    async write(key, data, contentType) {
      await client.send(
        new PutObjectCommand({ Bucket, Key: s3Key(key), Body: data, ContentType: contentType, ServerSideEncryption: 'AES256' }),
      );
    },
    async remove(key) {
      await client.send(new DeleteObjectCommand({ Bucket, Key: s3Key(key) }));
    },
    async exists(key) {
      try {
        await client.send(new HeadObjectCommand({ Bucket, Key: s3Key(key) }));
        return true;
      } catch (err) {
        const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
        if (status === 404 || (err as Error).name === 'NotFound') return false;
        throw err;
      }
    },
    async read(key) {
      const out = await client.send(new GetObjectCommand({ Bucket, Key: s3Key(key) }));
      return out.Body as Readable;
    },
  };
}

let driver: StorageDriver | null = null;
const active = (): StorageDriver => (driver ??= env.STORAGE_DRIVER === 's3' ? s3Driver() : localDriver);

export const storage = {
  applicationKey: (projectId: string, applicationId: string, extension: string) =>
    ['projects', segment(projectId), 'applications', segment(applicationId), `${randomUUID()}.${ext(extension)}`].join('/'),
  brandingKey: (projectId: string, extension: string) =>
    ['projects', segment(projectId), 'branding', `${randomUUID()}.${ext(extension)}`].join('/'),
  exportKey: (projectId: string, jobId: string, extension: string) =>
    ['projects', segment(projectId), 'exports', `${segment(jobId)}.${ext(extension)}`].join('/'),
  /* Whether a key belongs to the project (checked again before any read). */
  ownedBy: (key: string, projectId: string) => key.startsWith(`projects/${projectId.toLowerCase()}/`),

  write: (key: string, data: Buffer, contentType: string) => active().write(key, data, contentType),
  remove: (key: string) => active().remove(key),
  exists: (key: string) => active().exists(key),
  read: (key: string) => active().read(key),
};
