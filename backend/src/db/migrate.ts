import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import bcrypt from 'bcryptjs';
import { prisma } from './prisma.js';
import { config } from '../config.js';
import { DEFAULT_ROLES, PERMISSION_CATALOG } from '../rbac/permissions.js';
import { logger } from '../utils/logger.js';

const run = promisify(execFile);
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const prismaCli = path.join(path.dirname(createRequire(import.meta.url).resolve('prisma/package.json')), 'build/index.js');

async function prismaCmd(...args: string[]) {
  const { stdout } = await run(process.execPath, [prismaCli, ...args], {
    cwd: projectRoot,
    env: { ...process.env, DATABASE_URL: config.DATABASE_URL },
  });
  return stdout;
}

/**
 * Databases created before the move to Prisma were migrated by a hand-rolled runner that
 * recorded files in `schema_migrations`. Mark those same migrations as applied in Prisma's
 * history once, so `migrate deploy` does not try to re-create existing tables.
 */
const LEGACY_MIGRATIONS: Record<string, string> = {
  '001_init.sql': '20260101000000_init',
  '002_reachability.sql': '20260102000000_reachability',
};

async function baselineLegacyDatabase() {
  const [state] = await prisma.$queryRaw<{ legacy: boolean; managed: boolean }[]>`
    SELECT to_regclass('public.schema_migrations') IS NOT NULL AS legacy,
           to_regclass('public._prisma_migrations') IS NOT NULL AS managed`;
  if (!state.legacy || state.managed) return;

  const applied = await prisma.$queryRaw<{ name: string }[]>`SELECT name FROM schema_migrations`;
  for (const { name } of applied) {
    const migration = LEGACY_MIGRATIONS[name];
    if (!migration) continue;
    logger.info({ legacy: name, migration }, 'baselining migration applied by the previous runner');
    try {
      await prismaCmd('migrate', 'resolve', '--applied', migration);
    } catch (err) {
      // Another replica baselined it first
      if (!String((err as { stderr?: string }).stderr).includes('P3008')) throw err;
    }
  }
}

/** Apply pending Prisma migrations (Prisma takes an advisory lock, so replicas can race safely). */
export async function runMigrations() {
  await baselineLegacyDatabase();
  const out = await prismaCmd('migrate', 'deploy');
  logger.info({ output: out.trim().split('\n').at(-1) }, 'prisma migrate deploy');
}

/** Idempotent: syncs permission catalog, ensures default roles, creates first admin. */
export async function seed() {
  await prisma.$transaction(
    async (tx) => {
      for (const p of PERMISSION_CATALOG) {
        await tx.permission.upsert({
          where: { key: p.key },
          create: p,
          update: { description: p.description, category: p.category },
        });
      }

      for (const role of DEFAULT_ROLES) {
        const existing = await tx.role.findUnique({ where: { name: role.name }, select: { id: true } });
        const { id } = existing
          ? await tx.role.update({ where: { id: existing.id }, data: { is_system: true }, select: { id: true } })
          : await tx.role.create({
              data: { name: role.name, description: role.description, is_system: true },
              select: { id: true },
            });
        // Only grant defaults on first creation, except Administrator which always gets everything
        if (!existing || role.name === 'Administrator') {
          await tx.rolePermission.createMany({
            data: role.permissions.map((permission_key) => ({ role_id: id, permission_key })),
            skipDuplicates: true,
          });
        }
      }

      if (!(await tx.user.findFirst({ select: { id: true } }))) {
        await tx.user.create({
          data: {
            email: config.ADMIN_EMAIL.toLowerCase(),
            name: 'System Administrator',
            password_hash: await bcrypt.hash(config.ADMIN_PASSWORD, 12),
            user_roles: { create: { role: { connect: { name: 'Administrator' } } } },
          },
        });
        logger.info({ email: config.ADMIN_EMAIL }, 'created initial administrator account');
      }
    },
    { timeout: 30_000 },
  );
}

// Allow `node dist/db/migrate.js` as a standalone command
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  runMigrations()
    .then(seed)
    .then(() => {
      logger.info('migrations complete');
      return prisma.$disconnect();
    })
    .catch((err) => {
      logger.error(err);
      process.exit(1);
    });
}
