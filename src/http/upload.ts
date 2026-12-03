import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Request, RequestHandler } from 'express';
import multer from 'multer';
import { config } from '../config';
import { AppError } from './errors';

const MB = 1024 * 1024;
const tmpDir = path.join(os.tmpdir(), 'forms-uploads');
fs.mkdirSync(tmpDir, { recursive: true });

/*
 * One file per request (field "file"), to a temporary file deleted when the answer has been sent. The multipart limit is
 * the largest any field allows (UPLOAD_MAX_MB); the field's own limit, type and count are checked by the handler.
 */
export function singleFile(maxMb = config.uploads.maxMb, fields = 4): RequestHandler {
  const receive = multer({
    storage: multer.diskStorage({ destination: tmpDir }),
    limits: { fileSize: maxMb * MB, files: 1, fields, fieldSize: 8 * 1024 },
    defParamCharset: 'utf8',
  }).single('file');
  return (req, res, next) => {
    receive(req, res, (err: unknown) => {
      const f = uploadedFile(req);
      res.on('close', () => f?.path && fs.rm(f.path, { force: true }, () => undefined));
      if (!err) return next();
      if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE')
        return next(AppError.validation([{ field: 'file', message: `File is larger than ${maxMb} MB` }]));
      if (err instanceof multer.MulterError) return next(AppError.badRequest(err.message));
      next(err instanceof Error && !('code' in err) ? AppError.badRequest('Malformed upload') : err);
    });
  };
}

export const uploadedFile = (req: Request): Express.Multer.File | undefined => (req as Request & { file?: Express.Multer.File }).file;

export const readUpload = async (f: Express.Multer.File) => fs.promises.readFile(f.path);
