import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcryptjs';
import { pool, withTransaction } from './pool.js';
import { config } from '../config.js';
import { DEFAULT_ROLES, PERMISSION_CATALOG } from '../rbac/permissions.js';
import { logger } from '../utils/logger.js';

const migrationsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations');

export async function runMigrations() {
  await pool.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`);

  // Serialize concurrent API replicas
  const lock = await pool.connect();
  try {
    await lock.query('SELECT pg_advisory_lock(424242)');
    const files = (await fs.readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort();
    const { rows } = await lock.query<{ name: string }>('SELECT name FROM schema_migrations');
    const applied = new Set(rows.map((r) => r.name));

    for (const file of files) {
      if (applied.has(file)) continue;
      const sql = await fs.readFile(path.join(migrationsDir, file), 'utf8');
      logger.info({ file }, 'applying migration');
      await lock.query('BEGIN');
      try {
        await lock.query(sql);
        await lock.query('INSERT INTO schema_migrations(name) VALUES ($1)', [file]);
        await lock.query('COMMIT');
      } catch (err) {
        await lock.query('ROLLBACK');
        throw err;
      }
    }
  } finally {
    await lock.query('SELECT pg_advisory_unlock(424242)');
    lock.release();
  }
}

/** Idempotent: syncs permission catalog, ensures default roles, creates first admin. */
export async function seed() {
  await withTransaction(async (c) => {
    for (const p of PERMISSION_CATALOG) {
      await c.query(
        `INSERT INTO permissions(key, description, category) VALUES ($1,$2,$3)
         ON CONFLICT (key) DO UPDATE SET description = EXCLUDED.description, category = EXCLUDED.category`,
        [p.key, p.description, p.category],
      );
    }

    for (const role of DEFAULT_ROLES) {
      const { rows } = await c.query<{ id: number; inserted: boolean }>(
        `INSERT INTO roles(name, description, is_system) VALUES ($1,$2,TRUE)
         ON CONFLICT (name) DO UPDATE SET is_system = TRUE
         RETURNING id, (xmax = 0) AS inserted`,
        [role.name, role.description],
      );
      const { id, inserted } = rows[0];
      // Only grant defaults on first creation, except Administrator which always gets everything
      if (inserted || role.name === 'Administrator') {
        for (const perm of role.permissions) {
          await c.query(
            'INSERT INTO role_permissions(role_id, permission_key) VALUES ($1,$2) ON CONFLICT DO NOTHING',
            [id, perm],
          );
        }
      }
    }

    const { rows: users } = await c.query('SELECT 1 FROM users LIMIT 1');
    if (users.length === 0) {
      const hash = await bcrypt.hash(config.ADMIN_PASSWORD, 12);
      const { rows: u } = await c.query<{ id: string }>(
        `INSERT INTO users(email, name, password_hash) VALUES ($1,'System Administrator',$2) RETURNING id`,
        [config.ADMIN_EMAIL.toLowerCase(), hash],
      );
      await c.query(
        `INSERT INTO user_roles(user_id, role_id) SELECT $1, id FROM roles WHERE name = 'Administrator'`,
        [u[0].id],
      );
      logger.info({ email: config.ADMIN_EMAIL }, 'created initial administrator account');
    }
  });
}

// Allow `node dist/db/migrate.js` as a standalone command
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  runMigrations()
    .then(seed)
    .then(() => {
      logger.info('migrations complete');
      return pool.end();
    })
    .catch((err) => {
      logger.error(err);
      process.exit(1);
    });
}
