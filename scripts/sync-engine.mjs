/*
 * The form engine (src/engine) is shared with the frontend: this copies it to ../ipp_frontend/src/engine.
 *   npm run engine:sync    copy
 *   npm run engine:check   fail when the frontend's copy differs (CI)
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const from = path.resolve(here, '..', 'src', 'engine');
const to = path.resolve(here, '..', '..', 'ipp_frontend', 'src', 'engine');
const check = process.argv.includes('--check');
const HEADER = '/* Copied from ipp_backend/src/engine by `npm run engine:sync`. Do not edit here. */\n';

if (!existsSync(path.dirname(to))) {
  console.error(`Frontend not found at ${path.dirname(to)}`);
  process.exit(check ? 1 : 0);
}
mkdirSync(to, { recursive: true });
let differ = 0;
for (const f of readdirSync(from).filter((n) => n.endsWith('.ts'))) {
  const content = HEADER + readFileSync(path.join(from, f), 'utf8').replace(/\r\n/g, '\n');
  const target = path.join(to, f);
  const current = existsSync(target) ? readFileSync(target, 'utf8').replace(/\r\n/g, '\n') : null;
  if (current === content) continue;
  differ++;
  if (check) console.error(`differs: ${f}`);
  else writeFileSync(target, content);
}
if (check && differ) process.exit(1);
console.log(check ? 'engine copies are identical' : `engine synced (${differ} file${differ === 1 ? '' : 's'} written)`);
