import type { UploadKind } from '../engine/types';

/*
 * The type of an uploaded file, detected from its content (magic bytes), never from its name alone; the name's extension
 * must agree. Office documents are ZIP (docx, xlsx) or OLE (doc, xls) containers; csv and txt must be valid UTF-8 text
 * without NUL bytes.
 */
export interface DetectedType {
  kind: UploadKind;
  ext: string;
  mime: string;
}

const starts = (buf: Buffer, bytes: number[], at = 0) => buf.length >= at + bytes.length && bytes.every((b, i) => buf[at + i] === b);

function isText(buf: Buffer): boolean {
  if (buf.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return true;
  } catch {
    return false;
  }
}

export function detectFileType(buf: Buffer, fileName: string): DetectedType | null {
  const name = fileName.toLowerCase();
  const extension = name.includes('.') ? name.split('.').pop()! : '';
  if (starts(buf, [0x25, 0x50, 0x44, 0x46, 0x2d])) return extension === 'pdf' ? { kind: 'pdf', ext: 'pdf', mime: 'application/pdf' } : null;
  if (starts(buf, [0xff, 0xd8, 0xff]))
    return ['jpg', 'jpeg'].includes(extension) ? { kind: 'jpg', ext: 'jpg', mime: 'image/jpeg' } : null;
  if (starts(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    return extension === 'png' ? { kind: 'png', ext: 'png', mime: 'image/png' } : null;
  if (starts(buf, [0x52, 0x49, 0x46, 0x46]) && buf.subarray(8, 12).toString('latin1') === 'WEBP')
    return extension === 'webp' ? { kind: 'webp', ext: 'webp', mime: 'image/webp' } : null;
  if (starts(buf, [0x50, 0x4b, 0x03, 0x04])) {
    if (extension === 'docx')
      return { kind: 'docx', ext: 'docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };
    if (extension === 'xlsx') return { kind: 'xlsx', ext: 'xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
    return null;
  }
  if (starts(buf, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) {
    if (extension === 'doc') return { kind: 'doc', ext: 'doc', mime: 'application/msword' };
    if (extension === 'xls') return { kind: 'xls', ext: 'xls', mime: 'application/vnd.ms-excel' };
    return null;
  }
  if ((extension === 'csv' || extension === 'txt') && buf.length > 0 && isText(buf))
    return extension === 'csv' ? { kind: 'csv', ext: 'csv', mime: 'text/csv' } : { kind: 'txt', ext: 'txt', mime: 'text/plain' };
  return null;
}

export const IMAGE_KINDS: readonly UploadKind[] = ['jpg', 'png', 'webp'];
export const DEFAULT_FILE_KINDS: readonly UploadKind[] = ['pdf', 'jpg', 'png'];
