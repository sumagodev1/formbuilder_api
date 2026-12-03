import net from 'node:net';
import { env } from '../config/env';
import { AppError } from '../http/errors';
import { logger } from '../lib/logger';

/*
 * Malware scanning of uploads where a scanner is available: ClamAV's clamd over TCP (INSTREAM). Configure CLAMAV_HOST
 * (and CLAMAV_PORT). An infected file is refused. When clamd cannot be reached, the upload is refused if
 * CLAMAV_REQUIRED=true, otherwise accepted and the failure logged. Without CLAMAV_HOST nothing is scanned (documented).
 */
export const scannerConfigured = () => !!env.CLAMAV_HOST;

function clamdScan(data: Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: env.CLAMAV_HOST!, port: env.CLAMAV_PORT });
    const chunks: Buffer[] = [];
    socket.setTimeout(15_000, () => socket.destroy(new Error('clamd timeout')));
    socket.on('connect', () => {
      socket.write('zINSTREAM\0');
      for (let i = 0; i < data.length; i += 64 * 1024) {
        const part = data.subarray(i, i + 64 * 1024);
        const size = Buffer.alloc(4);
        size.writeUInt32BE(part.length);
        socket.write(size);
        socket.write(part);
      }
      socket.write(Buffer.alloc(4));
    });
    socket.on('data', (c) => chunks.push(c));
    socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8').replace(/\0/g, '').trim()));
    socket.on('error', reject);
  });
}

export async function scanUpload(data: Buffer, field: string): Promise<void> {
  if (!scannerConfigured()) return;
  let answer: string;
  try {
    answer = await clamdScan(data);
  } catch (err) {
    logger.error({ err }, 'virus scanner unreachable');
    if (env.CLAMAV_REQUIRED) throw AppError.unavailable('Files cannot be checked right now. Please try again later.', 'SCANNER_UNAVAILABLE');
    return;
  }
  if (/FOUND$/.test(answer)) {
    logger.warn({ field, verdict: answer.replace(/^stream:\s*/, '') }, 'upload refused by the virus scanner');
    throw AppError.validation([{ field, message: 'This file was refused by the security check.' }]);
  }
  if (!/OK$/.test(answer)) {
    logger.error({ answer: answer.slice(0, 100) }, 'unexpected virus scanner answer');
    if (env.CLAMAV_REQUIRED) throw AppError.unavailable('Files cannot be checked right now. Please try again later.', 'SCANNER_UNAVAILABLE');
  }
}
