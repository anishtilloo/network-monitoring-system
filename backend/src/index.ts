import express, { type NextFunction, type Request, type Response } from 'express';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import { config } from './config.js';
import { prisma } from './db/prisma.js';
import { runMigrations, seed } from './db/migrate.js';
import { authenticate } from './middleware/auth.js';
import { recoverStaleJobs } from './services/discovery.js';
import { startDiscoveryScheduler, stopDiscoveryScheduler } from './services/discovery-engine/scheduler.js';
import { startPoller, stopPoller } from './services/poller.js';
import { HttpError } from './utils/http.js';
import { logger } from './utils/logger.js';
import authRoutes from './routes/auth.js';
import userRoutes from './routes/users.js';
import roleRoutes from './routes/roles.js';
import auditRoutes from './routes/audit.js';
import locationRoutes from './routes/locations.js';
import deviceRoutes from './routes/devices.js';
import dashboardRoutes from './routes/dashboard.js';
import discoveryRoutes from './routes/discovery.js';

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
// Prisma returns BIGINT columns (ids, byte counters, uptime) as bigint, which JSON cannot encode
app.set('json replacer', (_key: string, value: unknown) => (typeof value === 'bigint' ? Number(value) : value));
app.use(helmet());
app.use(cors({ origin: config.CORS_ORIGIN.split(','), credentials: true }));
app.use(express.json({ limit: '1mb' }));
app.use(cookieParser());
app.use(pinoHttp({ logger, autoLogging: { ignore: (req) => req.url === '/api/health' } }));

app.get('/api/health', async (_req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.json({ status: 'ok' });
  } catch {
    res.status(503).json({ status: 'db-unavailable' });
  }
});

app.use('/api/auth', authRoutes);
app.use('/api/users', authenticate, userRoutes);
app.use('/api/roles', authenticate, roleRoutes);
app.use('/api/audit', authenticate, auditRoutes);
app.use('/api/locations', authenticate, locationRoutes);
app.use('/api/devices', authenticate, deviceRoutes);
app.use('/api/dashboard', authenticate, dashboardRoutes);
app.use('/api/discovery', authenticate, discoveryRoutes);

app.use('/api', (_req, _res, next) => next(new HttpError(404, 'Route not found')));

// eslint-disable-next-line @typescript-eslint/no-unused-vars
app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof HttpError) {
    return res.status(err.status).json({ error: err.message, details: err.details });
  }
  if ((err as any)?.type === 'entity.parse.failed') return res.status(400).json({ error: 'Malformed JSON body' });
  req.log?.error({ err }, 'unhandled error');
  res.status(500).json({ error: 'Internal server error' });
});

/** Wait for Postgres (it may still be starting) instead of crashing on the first failed connect. */
async function waitForDatabase(attempts = 30, delayMs = 2000) {
  for (let i = 1; i <= attempts; i++) {
    try {
      await prisma.$queryRaw`SELECT 1`;
      if (i > 1) logger.info('database is reachable');
      return;
    } catch (err) {
      // The pg driver adapter reports connection problems as P2010 with the cause attached
      const cause = (err as { meta?: { driverAdapterError?: { cause?: { kind?: string; originalCode?: string } } } })
        .meta?.driverAdapterError?.cause;
      // Wrong credentials / missing database won't fix themselves by waiting
      if (cause?.kind === 'AuthenticationFailed' || cause?.kind === 'DatabaseDoesNotExist') throw err;
      const message = (err as Error).message.split('\n').at(-1);
      logger.warn({ attempt: i, of: attempts, reason: cause?.kind, code: cause?.originalCode, message }, 'database not ready, retrying');
      if (i === attempts) throw err;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

async function main() {
  const safeUrl = config.DATABASE_URL.replace(/\/\/([^:]+):[^@]*@/, '//$1:***@');
  logger.info({ database: safeUrl }, 'connecting to database');
  await waitForDatabase();
  if (config.RUN_MIGRATIONS) {
    await runMigrations();
    await seed();
  }
  await recoverStaleJobs();
  const server = app.listen(config.PORT, () => logger.info({ port: config.PORT }, 'EMS API listening'));
  if (config.ENABLE_POLLER) startPoller();
  if (config.ENABLE_BACKGROUND_DISCOVERY) startDiscoveryScheduler();

  const shutdown = (signal: string) => {
    logger.info({ signal }, 'shutting down');
    stopPoller();
    stopDiscoveryScheduler();
    server.close(() => void prisma.$disconnect().finally(() => process.exit(0)));
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  logger.fatal({ err }, 'failed to start');
  process.exit(1);
});
