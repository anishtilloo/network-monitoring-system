import { defineConfig } from 'prisma/config';

// Same .env loading and default as src/config.ts, so the CLI and the app agree on the database.
try {
  process.loadEnvFile();
} catch {
  /* no .env file */
}

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  datasource: {
    url: process.env.DATABASE_URL ?? 'postgres://ems:ems@localhost:5433/ems',
  },
});
