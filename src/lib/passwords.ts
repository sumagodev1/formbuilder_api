import crypto from 'node:crypto';
import bcrypt from 'bcrypt';
import { z } from 'zod';
import { config } from '../config';

export const hashPassword = (password: string) => bcrypt.hash(password, config.bcryptRounds);

/* An unknown account is compared against this, so the answer takes as long as for a known one. */
const DUMMY = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), config.bcryptRounds);

export const passwordMatches = (password: string, hash: string | null | undefined) => bcrypt.compare(password, hash ?? DUMMY);

/* 10–72 characters (bcrypt reads 72 bytes) with a letter and a digit. */
export const passwordSchema = z
  .string()
  .min(10, 'Password must be at least 10 characters')
  .max(72, 'Password must be at most 72 characters')
  .refine((p) => /[A-Za-z]/.test(p) && /\d/.test(p), 'Password must contain a letter and a digit');
