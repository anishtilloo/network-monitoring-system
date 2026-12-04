import { config } from '../../config.js';
import { prisma, type Prisma } from '../../db/prisma.js';
import type { DiscoverySettings } from '../../generated/prisma/client.js';
import { expandTargets } from '../../utils/cidr.js';
import { logger } from '../../utils/logger.js';
import { getCredential } from '../credentials.js';
import { filterContext, firstPoll, jobNote, runWithProgress, skippedProfilesNote, startCandidates } from '../discovery.js';
import type { SnmpCredential } from '../snmp/client.js';
import { buildDeps } from './deps.js';
import { runPipeline, type PipelineDeps } from './pipeline.js';
import { getSettings, resolveCredentials } from './settings.js';

export type BackgroundKind = 'passive' | 'active';
type Schedule = Pick<
  DiscoverySettings,
  'passive_enabled' | 'passive_interval_min' | 'last_passive_at' | 'active_enabled' | 'active_interval_min' | 'last_active_at'
>;

const TICK_MS = 30_000;
const FIRST_PASSIVE_DELAY_MS = 60_000;
/** R11: no run starts sooner than this after boot, even when the last run time is stale. */
const BOOT_HEADROOM_MS = 60_000;
const KEEP_BACKGROUND_JOBS = 200;
const MIN_MS = 60_000;

/**
 * When `kind` is next due: one interval after its last run, but never before boot + 60 s (R11, a stale
 * last-run time after a restart); never run ⇒ 60 s (passive) / one interval (active) after boot.
 */
function nextRunAt(kind: BackgroundKind, s: Schedule, bootAt: Date): Date {
  const last = kind === 'passive' ? s.last_passive_at : s.last_active_at;
  const intervalMs = (kind === 'passive' ? s.passive_interval_min : s.active_interval_min) * MIN_MS;
  if (last) return new Date(Math.max(last.getTime() + intervalMs, bootAt.getTime() + BOOT_HEADROOM_MS));
  return new Date(bootAt.getTime() + (kind === 'passive' ? FIRST_PASSIVE_DELAY_MS : intervalMs));
}

const enabled = (kind: BackgroundKind, s: Schedule) => (kind === 'passive' ? s.passive_enabled : s.active_enabled);

/** Pure: kinds that should start now. Nothing is due while disabled or while that kind is running. */
export function dueKinds(s: Schedule, now: Date, bootAt: Date, running: { passive: boolean; active: boolean }): BackgroundKind[] {
  return (['passive', 'active'] as const).filter(
    (k) => enabled(k, s) && !running[k] && now.getTime() >= nextRunAt(k, s, bootAt).getTime(),
  );
}

// ---------------- In-memory scheduler state ----------------

const running = { passive: false, active: false };
/** Job row of the run in progress per kind, and whether the user asked to cancel it (R17). */
const currentJob: Record<BackgroundKind, string | null> = { passive: null, active: null };
const cancelRequested: Record<BackgroundKind, boolean> = { passive: false, active: false };
let bootAt = new Date();
let started = false;
let stopping = false;
let timer: NodeJS.Timeout | undefined;
let firstTick: NodeJS.Timeout | undefined;
/** Settings as of the last tick (or settings save); lets getSchedulerState stay synchronous. */
let cached: DiscoverySettings | null = null;

/** Known SNMP devices whose neighbour tables a passive run reads at hop 0 (credential decrypted per profile, unreadable ones skipped). */
async function knownSources(creds: SnmpCredential[]): Promise<{ ip: string; cred: SnmpCredential }[]> {
  const devices = await prisma.device.findMany({
    where: { snmp_enabled: true, credential_id: { not: null }, OR: [{ snmp_reachable: null }, { snmp_reachable: true }] },
    select: { ip: true, credential_id: true },
  });
  const byId = new Map<number, SnmpCredential | null>(creds.map((c) => [c.id, c]));
  const out: { ip: string; cred: SnmpCredential }[] = [];
  for (const d of devices) {
    const id = d.credential_id!;
    if (!byId.has(id)) byId.set(id, await getCredential(id));
    const cred = byId.get(id);
    if (cred) out.push({ ip: d.ip, cred });
  }
  return out;
}

/** Keep only the latest background job rows (results cascade). */
async function pruneBackgroundJobs() {
  const old = await prisma.discoveryJob.findMany({
    where: { trigger: { not: 'manual' }, status: { notIn: ['queued', 'running'] } },
    orderBy: { created_at: 'desc' },
    skip: KEEP_BACKGROUND_JOBS,
    select: { id: true },
  });
  if (old.length) await prisma.discoveryJob.deleteMany({ where: { id: { in: old.map((j) => j.id) } } });
}

/**
 * One background run, recorded as a DiscoveryJob with `trigger = kind`. Never throws: any error
 * marks the job failed. The run time is recorded even on failure so a broken config does not retry every tick.
 */
export async function runBackground(kind: BackgroundKind, run: typeof runPipeline = runPipeline): Promise<void> {
  let jobId: string | null = null;
  cancelRequested[kind] = false;
  const halted = () => stopping || cancelRequested[kind];
  const updateJob = (data: Prisma.DiscoveryJobUpdateInput) => prisma.discoveryJob.update({ where: { id: jobId! }, data });
  try {
    const s = await getSettings();
    const job = await prisma.discoveryJob.create({
      data: {
        trigger: kind,
        status: 'running',
        started_at: new Date(),
        targets: kind === 'active' ? s.scan_ranges : [],
        seeds: s.seed_ips,
        max_hops: s.max_hops,
        credential_ids: s.credential_ids,
        harvest_arp: true,
        // Passive only reads neighbour tables (ARP-only saves still happen); active also pings
        ping_sweep: kind === 'active',
        created_by: null,
      },
      select: { id: true },
    });
    jobId = job.id;
    currentJob[kind] = jobId;

    const { creds, unreadable } = await resolveCredentials(s.credential_ids);
    const skipped = skippedProfilesNote(unreadable);
    if (!creds.length) throw new Error(skipped ?? 'No SNMP credential profiles to use');
    if (skipped) await updateJob({ error: skipped });

    const seeds = [...new Set(s.seed_ips)];
    const ranges = kind === 'active' ? expandTargets(s.scan_ranges, config.DISCOVERY_MAX_HOSTS) : [];
    const start = startCandidates(ranges, seeds);
    const sources = kind === 'passive' ? await knownSources(creds) : [];
    // Background runs have no typed IPs: seeds are added via the filter's seed rule
    const typed = new Set<string>();
    const filter = await filterContext(s, typed);
    await updateJob({ total_hosts: start.length + sources.length });
    logger.info({ jobId, kind, hosts: start.length, knownSources: sources.length, maxHops: s.max_hops }, 'background discovery started');

    const base = buildDeps({ jobId, trigger: kind, creds, resolveDns: s.resolve_dns, dnsServers: s.dns_servers, typed });
    const newIds = new Set<string>();
    const deps: PipelineDeps = {
      ...base,
      onResult: async (r) => {
        if (r.isNew) newIds.add(r.deviceId);
        await base.onResult(r);
      },
      shouldStop: halted,
    };

    const result = await runWithProgress(
      jobId,
      {
        mode: kind === 'passive' ? 'background-passive' : 'background-active',
        start,
        knownSources: sources,
        maxHops: s.max_hops,
        maxCandidates: config.DISCOVERY_MAX_HOSTS,
        concurrency: Math.max(1, Math.floor(config.DISCOVERY_CONCURRENCY / 2)),
        pingSweep: kind === 'active',
        readTables: true,
        filter,
      },
      deps,
      run,
    );

    await markRun(kind);
    const status = halted() ? 'cancelled' : 'completed';
    await updateJob({ status, finished_at: new Date(), note: jobNote(result.capped, result.readOnlyRouters, config.DISCOVERY_MAX_HOSTS, result.truncatedTables) });
    logger.info({ jobId, kind, scanned: result.scanned, found: result.found, created: result.created, status }, 'background discovery finished');

    // First poll for devices this run created (known devices are polled by the poller anyway)
    if (!stopping) await firstPoll(result.snmpResponders.filter((r) => newIds.has(r.id)), result.unmanagedIds);
  } catch (err) {
    logger.error({ err, jobId, kind }, 'background discovery failed');
    await markRun(kind);
    if (jobId) {
      await updateJob({ status: 'failed', error: (err as Error).message, finished_at: new Date() }).catch((e) =>
        logger.error({ err: e, jobId }, 'could not mark background job failed'),
      );
    }
  } finally {
    currentJob[kind] = null;
    cancelRequested[kind] = false;
  }
  await pruneBackgroundJobs().catch((err) => logger.warn({ err }, 'background job prune failed'));
}

/** Records the run time (success or failure) and refreshes the cached schedule. */
async function markRun(kind: BackgroundKind) {
  try {
    const data = kind === 'passive' ? { last_passive_at: new Date() } : { last_active_at: new Date() };
    await prisma.discoverySettings.updateMany({ where: { id: 1 }, data });
    if (cached) cached = { ...cached, ...data };
  } catch (err) {
    logger.error({ err, kind }, 'could not record background run time');
  }
}

function launch(kind: BackgroundKind) {
  running[kind] = true;
  void runBackground(kind)
    .catch((err) => logger.error({ err, kind }, 'background discovery crashed'))
    .finally(() => {
      running[kind] = false;
    });
}

/** Cancels the background run whose job row is `jobId` (R17); false if no background run has that id. */
export function cancelBackground(jobId: string): boolean {
  for (const kind of ['passive', 'active'] as const) {
    if (currentJob[kind] === jobId) {
      cancelRequested[kind] = true;
      return true;
    }
  }
  return false;
}

async function tick() {
  try {
    const s = await getSettings();
    if (!started || stopping) return; // stopped while settings were loading
    cached = s;
    if (!s.allowed_subnets.length) return;
    const now = new Date();
    for (const kind of dueKinds(s, now, bootAt, { passive: false, active: false })) {
      if (running[kind]) logger.info({ kind }, 'background discovery skipped: previous run still in progress');
      else launch(kind);
    }
  } catch (err) {
    logger.error({ err }, 'discovery scheduler tick failed');
  }
}

/** Ticks every 30 s; each tick re-reads settings and starts the due kinds without awaiting them. */
export function startDiscoveryScheduler(): void {
  if (started) return;
  started = true;
  stopping = false;
  bootAt = new Date();
  logger.info({ tickSeconds: TICK_MS / 1000 }, 'discovery scheduler started');
  firstTick = setTimeout(() => void tick(), 5000);
  firstTick.unref();
  timer = setInterval(() => void tick(), TICK_MS);
  timer.unref();
}

export function stopDiscoveryScheduler(): void {
  started = false;
  stopping = true;
  clearTimeout(firstTick);
  clearInterval(timer);
}

/** "Run now": starts `kind` immediately; false if that kind is already running. */
export function triggerNow(kind: BackgroundKind): boolean {
  if (running[kind]) return false;
  launch(kind);
  return true;
}

/** Updates the cached settings (call after saving them) so getSchedulerState reflects the change at once. */
export function refreshSchedulerSettings(s: DiscoverySettings): void {
  cached = s;
}

export function getSchedulerState(): { nextPassiveAt: Date | null; nextActiveAt: Date | null; passiveRunning: boolean; activeRunning: boolean } {
  const next = (kind: BackgroundKind) =>
    started && cached && enabled(kind, cached) && cached.allowed_subnets.length ? nextRunAt(kind, cached, bootAt) : null;
  return { nextPassiveAt: next('passive'), nextActiveAt: next('active'), passiveRunning: running.passive, activeRunning: running.active };
}
