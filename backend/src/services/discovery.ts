import net from 'node:net';
import { config } from '../config.js';
import { prisma, type Prisma } from '../db/prisma.js';
import { expandTargets, mapLimit, parseSpans } from '../utils/cidr.js';
import { logger } from '../utils/logger.js';
import { loadCredentials, UNREADABLE_HINT } from './credentials.js';
import { buildDeps } from './discovery-engine/deps.js';
import type { Candidate, FilterContext } from './discovery-engine/filter.js';
import { ARP_TABLE_MAX_ROWS, ROUTE_TABLE_MAX_ROWS } from './discovery-engine/neighbours.js';
import { runPipeline, type PipelineDeps, type PipelineOptions, type PipelineResult } from './discovery-engine/pipeline.js';
import { pollDevice } from './poller.js';

const cancelled = new Set<string>();
const active = new Set<string>();

export function cancelJob(id: string) {
  cancelled.add(id);
}
export function isJobActive(id: string) {
  return active.has(id);
}

/** Settings row (singleton id 1); a missing row means defaults. */
async function loadSettings() {
  const s = await prisma.discoverySettings.findUnique({
    where: { id: 1 },
    select: { allowed_subnets: true, excluded_ranges: true, resolve_dns: true, dns_servers: true },
  });
  return s ?? { allowed_subnets: [], excluded_ranges: [], resolve_dns: true, dns_servers: [] };
}

/** Human-readable job note for the per-run cap, "read, not added" transit routers and row-capped neighbour tables. */
export function jobNote(
  capped: boolean,
  readOnlyRouters: string[],
  maxHosts: number,
  truncated: PipelineResult['truncatedTables'] = [],
): string | null {
  const parts: string[] = [];
  if (capped) parts.push(`Stopped adding candidates at the ${maxHosts}-host limit; some neighbours were not scanned.`);
  if (readOnlyRouters.length) {
    const n = readOnlyRouters.length;
    parts.push(`Read ${n} router${n === 1 ? '' : 's'} outside the allowed subnets (not added): ${readOnlyRouters.join(', ')}`);
  }
  const tables = [
    { table: 'route', label: 'Route', max: ROUTE_TABLE_MAX_ROWS },
    { table: 'arp', label: 'ARP', max: ARP_TABLE_MAX_ROWS },
  ] as const;
  for (const t of tables) {
    const ips = [...new Set(truncated.filter((x) => x.table === t.table).map((x) => x.ip))];
    if (ips.length) parts.push(`${t.label} table of ${ips.join(', ')} truncated at ${t.max} rows.`);
  }
  return parts.length ? parts.join(' ') : null;
}

/** Job `error` text for credential profiles that could not be decrypted; null when all were readable. */
export function skippedProfilesNote(unreadable: string[]): string | null {
  return unreadable.length ? `Skipped profile ${unreadable.map((n) => `"${n}"`).join(', ')}: it ${UNREADABLE_HINT}` : null;
}

/** Hop-0 candidates. A seed that is also a range IP is a seed (always added and read). */
export function startCandidates(ranges: string[], seeds: string[]): Candidate[] {
  const seedSet = new Set(seeds);
  return [
    ...[...seedSet].map((ip): Candidate => ({ ip, hop: 0, source: 'seed' })),
    ...ranges.filter((ip) => !seedSet.has(ip)).map((ip): Candidate => ({ ip, hop: 0, source: 'range' })),
  ];
}

/**
 * IPs the user typed individually (R16): single-IPv4 targets (no "/" or "-") plus seeds. These skip the
 * excluded/ignored checks and are un-ignored when found; IPs expanded from a CIDR or range are not typed.
 */
export function typedIps(targets: string[], seeds: string[]): Set<string> {
  const single = targets.map((t) => t.trim()).filter((t) => net.isIPv4(t));
  return new Set([...single, ...seeds]);
}

/** Filter inputs from the settings row plus the current ignored list. */
export async function filterContext(
  settings: { allowed_subnets: string[]; excluded_ranges: string[] },
  typed: Set<string>,
): Promise<Omit<FilterContext, 'mode'>> {
  const ignored = new Set((await prisma.discoveryIgnoredIp.findMany({ select: { ip: true } })).map((r) => r.ip));
  return { allowed: parseSpans(settings.allowed_subnets), excluded: parseSpans(settings.excluded_ranges), ignored, typed };
}

/**
 * Runs the pipeline, writing progress to the job row every second and once at the end
 * (also when the pipeline throws, so partial progress is kept).
 */
export async function runWithProgress(
  jobId: string,
  opts: PipelineOptions,
  deps: PipelineDeps,
  run: typeof runPipeline = runPipeline,
): Promise<PipelineResult> {
  let progress = { scanned: 0, found: 0, created: 0, total: opts.start.length };
  const flush = () =>
    prisma.discoveryJob.update({
      where: { id: jobId },
      data: { scanned_hosts: progress.scanned, found_devices: progress.found, new_devices: progress.created, total_hosts: progress.total },
    });
  const timer = setInterval(() => void flush().catch(() => {}), 1000);
  let result: PipelineResult;
  try {
    result = await run(opts, { ...deps, onProgress: (p) => (progress = p) });
  } catch (err) {
    await flush().catch(() => {});
    throw err;
  } finally {
    clearInterval(timer);
  }
  progress = { scanned: result.scanned, found: result.found, created: result.created, total: Math.max(progress.total, result.scanned) };
  await flush();
  return result;
}

/**
 * Take a first measurement so the UI has data immediately: full SNMP poll for responders,
 * reachability check for ping/ARP-only devices (gives ARP neighbours a real up/down status).
 */
export async function firstPoll(snmpResponders: PipelineResult['snmpResponders'], unmanagedIds: string[]) {
  await mapLimit(snmpResponders, config.POLL_CONCURRENCY, async (r) => {
    await pollDevice(r.id, r.cred).catch((err) => logger.warn({ err, ip: r.ip }, 'initial poll failed'));
  });
  await mapLimit(unmanagedIds, config.POLL_CONCURRENCY, async (id) => {
    await pollDevice(id).catch((err) => logger.warn({ err, deviceId: id }, 'initial reachability check failed'));
  });
}

export async function runDiscoveryJob(jobId: string) {
  active.add(jobId);
  const job = await prisma.discoveryJob.findUnique({
    where: { id: jobId },
    select: { targets: true, seeds: true, max_hops: true, credential_ids: true, harvest_arp: true, ping_sweep: true },
  });
  if (!job) return;
  const updateJob = (data: Prisma.DiscoveryJobUpdateInput) => prisma.discoveryJob.update({ where: { id: jobId }, data });

  try {
    const { creds, unreadable } = await loadCredentials(job.credential_ids);
    const skipped = skippedProfilesNote(unreadable);
    if (!creds.length) throw new Error(skipped ?? 'No valid SNMP credential profiles selected');
    if (skipped) await updateJob({ error: skipped });

    const settings = await loadSettings();
    const ranges = expandTargets(job.targets, config.DISCOVERY_MAX_HOSTS);
    const seeds = [...new Set(job.seeds)];
    const typed = typedIps(job.targets, seeds);
    const start = startCandidates(ranges, seeds);
    const filter = await filterContext(settings, typed);

    await updateJob({ status: 'running', started_at: new Date(), total_hosts: start.length });
    logger.info({ jobId, hosts: start.length, seeds: seeds.length, maxHops: job.max_hops }, 'discovery started');

    const deps = {
      ...buildDeps({ jobId, trigger: 'manual', creds, resolveDns: settings.resolve_dns, dnsServers: settings.dns_servers, typed }),
      shouldStop: () => cancelled.has(jobId),
    };

    const result = await runWithProgress(
      jobId,
      {
        mode: 'manual',
        start,
        maxHops: job.max_hops,
        maxCandidates: config.DISCOVERY_MAX_HOSTS,
        concurrency: config.DISCOVERY_CONCURRENCY,
        pingSweep: job.ping_sweep,
        readTables: job.harvest_arp,
        filter,
      },
      deps,
    );

    const status = cancelled.has(jobId) ? 'cancelled' : 'completed';
    await updateJob({ status, finished_at: new Date(), note: jobNote(result.capped, result.readOnlyRouters, config.DISCOVERY_MAX_HOSTS, result.truncatedTables) });
    logger.info({ jobId, scanned: result.scanned, found: result.found, created: result.created, status }, 'discovery finished');

    await firstPoll(result.snmpResponders, result.unmanagedIds);
  } catch (err) {
    logger.error({ err, jobId }, 'discovery failed');
    await updateJob({ status: 'failed', error: (err as Error).message, finished_at: new Date() });
  } finally {
    active.delete(jobId);
    cancelled.delete(jobId);
  }
}

/** Jobs left "running" by a crash/restart can never finish; mark them failed. */
export async function recoverStaleJobs() {
  await prisma.discoveryJob.updateMany({
    where: { status: { in: ['queued', 'running'] } },
    data: { status: 'failed', error: 'Interrupted by server restart', finished_at: new Date() },
  });
}
