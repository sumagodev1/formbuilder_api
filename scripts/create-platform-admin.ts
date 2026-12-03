/*
 * Creates a Platform Super Admin, or gives an existing one a new password (and ends their sessions):
 *   PLATFORM_PASSWORD='…' npm run platform:admin -- admin@example.com "Full Name"
 * The password is read from the environment only (never from the command line, which shells keep in their history) and is
 * never printed.
 */
import { hashPassword, passwordSchema } from '../src/lib/passwords';
import { one, pool, withSystem } from '../src/db/pool';
import { pending } from '../src/db/migrate';

async function main(): Promise<void> {
  const [emailArg, ...nameParts] = process.argv.slice(2);
  const email = emailArg?.trim().toLowerCase();
  const name = nameParts.join(' ').trim() || 'Platform Administrator';
  const password = process.env.PLATFORM_PASSWORD ?? '';
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Usage: PLATFORM_PASSWORD=… npm run platform:admin -- <email> "<name>"');
  const ok = passwordSchema.safeParse(password);
  if (!ok.success) throw new Error(`PLATFORM_PASSWORD: ${ok.error.issues[0]!.message}`);
  if ((await pending()).length) throw new Error('Pending migrations: run "npm run db:migrate" first');
  const hash = await hashPassword(password);
  const result = await withSystem(async (db) => {
    const existing = await one<{ id: string }>(`SELECT id FROM platform_admins WHERE email = $1`, [email], db);
    if (existing) {
      await db.query(`UPDATE platform_admins SET password_hash = $2, status = 'ACTIVE', failed_logins = 0, locked_until = NULL WHERE id = $1`, [existing.id, hash]);
      await db.query(`UPDATE platform_sessions SET revoked_at = now() WHERE admin_id = $1 AND revoked_at IS NULL`, [existing.id]);
      return 'password changed';
    }
    await db.query(`INSERT INTO platform_admins (email, name, password_hash) VALUES ($1, $2, $3)`, [email, name, hash]);
    return 'created';
  });
  console.log(`Super Admin ${email}: ${result}`);
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
