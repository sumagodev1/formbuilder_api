import { env } from '../../config/env';
import { hashPassword } from '../../lib/passwords';
import { PERMISSIONS } from '../../rbac/permissions';
import { one, withSystem } from '../pool';

/*
 * Safe to run again: the permission catalogue (added, updated, never removed while a role uses a key) and, when
 * PLATFORM_ADMIN_EMAIL and PLATFORM_ADMIN_PASSWORD are set, the first Super Admin (never overwritten).
 */
export async function seed(): Promise<Record<string, number | string>> {
  return withSystem(async (db) => {
    let i = 0;
    for (const p of PERMISSIONS)
      await db.query(
        `INSERT INTO permissions (key, module, action, description, sort_order) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (key) DO UPDATE SET module = EXCLUDED.module, action = EXCLUDED.action, description = EXCLUDED.description, sort_order = EXCLUDED.sort_order`,
        [p.key, p.module, p.action, p.description, i++],
      );
    await db.query(
      `DELETE FROM permissions WHERE NOT (key = ANY($1::text[])) AND NOT EXISTS (SELECT 1 FROM role_permissions rp WHERE rp.permission_key = permissions.key)
         AND NOT EXISTS (SELECT 1 FROM admin_role_permissions ap WHERE ap.permission_key = permissions.key)`,
      [
      PERMISSIONS.map((p) => p.key),
    ]);
    let admin = 'not configured';
    if (env.PLATFORM_ADMIN_EMAIL && env.PLATFORM_ADMIN_PASSWORD) {
      const email = env.PLATFORM_ADMIN_EMAIL.toLowerCase();
      const exists = await one(`SELECT 1 FROM platform_admins WHERE email = $1`, [email], db);
      if (exists) admin = 'exists';
      else {
        await db.query(`INSERT INTO platform_admins (email, name, password_hash) VALUES ($1, 'Platform Administrator', $2)`, [email, await hashPassword(env.PLATFORM_ADMIN_PASSWORD)]);
        admin = 'created';
      }
    }
    return { permissions: PERMISSIONS.length, superAdmin: admin };
  });
}
