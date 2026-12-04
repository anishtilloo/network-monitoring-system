import type { SnmpCredential } from '../snmp/client.js';
import type { SystemInfo } from '../poller.js';
import { mapLimit } from '../../utils/cidr.js';
import { logger } from '../../utils/logger.js';
import { decide, type Candidate, type CandidateSource, type FilterContext } from './filter.js';
import type { NeighbourTable, Neighbours } from './neighbours.js';

export type KnownDevice = { id: string; snmp: boolean; credential: SnmpCredential | null };
export type ProbeHit = { cred: SnmpCredential; sys: SystemInfo };
type Saved = { id: string; isNew: boolean; changed: boolean };
type Reach = { up: boolean; method: 'icmp' | 'tcp' | null; rttMs: number | null };

export interface PipelineDeps {
  known(ip: string): Promise<KnownDevice | null>;
  isIgnored(ip: string): Promise<boolean>; // re-checked immediately before every insert
  probeSnmp(ip: string): Promise<ProbeHit | null>; // tries creds in order
  reach(ip: string): Promise<{ up: boolean; method: 'icmp' | 'tcp' | null; rttMs: number | null }>;
  readNeighbours(ip: string, cred: SnmpCredential): Promise<Neighbours>;
  saveSnmp(ip: string, hit: ProbeHit, c: Candidate): Promise<{ id: string; isNew: boolean; changed: boolean }>;
  saveReachable(ip: string, r: { up: boolean; method: string | null; rttMs: number | null }, c: Candidate): Promise<{ id: string; isNew: boolean; changed: boolean }>;
  saveArpOnly(ip: string, mac: string | null): Promise<{ id: string; isNew: boolean; changed: boolean }>;
  updateMac(ip: string, mac: string): Promise<void>;
  onResult(r: { ip: string; deviceId: string; source: CandidateSource | 'snmp' | 'ping'; responded: boolean; isNew: boolean; changed: boolean; sys?: SystemInfo }): Promise<void>;
  onProgress(p: { scanned: number; found: number; created: number; total: number }): void;
  shouldStop(): boolean;
}

export type PipelineOptions = {
  mode: 'manual' | 'background-passive' | 'background-active';
  start: Candidate[]; // hop-0 range IPs and seeds
  knownSources?: { ip: string; cred: SnmpCredential }[]; // passive: known SNMP devices read at hop 0, no probe
  maxHops: number;
  maxCandidates: number;
  concurrency: number;
  pingSweep: boolean;
  readTables: boolean;
  filter: Omit<FilterContext, 'mode'>;
};

export type PipelineResult = {
  scanned: number;
  found: number;
  created: number;
  capped: boolean;
  readOnlyRouters: string[];
  /** Responders whose route or ARP table hit its row cap. */
  truncatedTables: { ip: string; table: NeighbourTable }[];
  snmpResponders: { id: string; ip: string; cred: SnmpCredential }[];
  unmanagedIds: string[];
};

const KNOWN_SOURCE_CONCURRENCY = 8;

/** Runs an I/O-guarded step; failures are logged (never with credentials) and yield null. */
async function attempt<T>(step: string, ip: string, fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (err) {
    logger.warn({ ip, step, err: err instanceof Error ? err.message : String(err) }, 'discovery candidate step failed');
    return null;
  }
}

/** Breadth-first discovery: decide → probe → save → read neighbours → next hop. Pure orchestration over `deps`. */
export async function runPipeline(opts: PipelineOptions, deps: PipelineDeps): Promise<PipelineResult> {
  const ctx: FilterContext = { ...opts.filter, mode: opts.mode === 'manual' ? 'manual' : 'background' };
  const background = opts.mode !== 'manual';
  const res: PipelineResult = { scanned: 0, found: 0, created: 0, capped: false, readOnlyRouters: [], truncatedTables: [], snmpResponders: [], unmanagedIds: [] };
  const seen = new Set<string>();
  const deviceIps = new Set<string>(); // IPs known to have a device row (for MAC updates)
  const selfAddrs = new Set<string>(); // responders' other interface addresses: never probed or saved on their own
  const arpIps = new Set<string>(); // queued IPs that appeared in an ARP table (may be merged into a route candidate)
  let pending = new Map<string, Candidate>(); // next hop's queue
  let failed = false; // set on the first fatal (save/onResult) error: no new candidate starts after it
  const stop = () => failed || deps.shouldStop();
  const fatal = <T>(fn: (item: T) => Promise<void>) => async (item: T) => {
    try {
      await fn(item);
    } catch (err) {
      failed = true;
      throw err;
    }
  };

  const enqueue = async (c: Candidate) => {
    const queued = pending.get(c.ip);
    if (queued) {
      if (c.source === 'arp') arpIps.add(c.ip);
      if (c.mac && !queued.mac) queued.mac = c.mac;
      if (c.source === 'route' && queued.source === 'arp') queued.source = 'route'; // routers matter more than hosts
      return;
    }
    if (selfAddrs.has(c.ip)) return;
    if (seen.has(c.ip)) {
      if (c.mac && deviceIps.has(c.ip)) await deps.updateMac(c.ip, c.mac);
      return;
    }
    if (seen.size >= opts.maxCandidates) {
      res.capped = true;
      return;
    }
    seen.add(c.ip);
    if (c.source === 'arp') arpIps.add(c.ip);
    pending.set(c.ip, { ...c });
  };

  /** Reads a responder's ARP/route tables and queues them at hop+1 (only below maxHops). */
  const expand = async (ip: string, cred: SnmpCredential, hop: number) => {
    if (!opts.readTables || hop >= opts.maxHops) return;
    const n = await attempt('readNeighbours', ip, () => deps.readNeighbours(ip, cred));
    if (!n) return;
    for (const own of n.ownAddrs) {
      if (own === ip || (seen.has(own) && !pending.has(own))) continue; // already handled as a candidate
      selfAddrs.add(own);
      pending.delete(own); // queued earlier from another device's tables
      arpIps.delete(own);
    }
    for (const table of n.truncated) res.truncatedTables.push({ ip, table });
    for (const nh of n.nextHops) await enqueue({ ip: nh, hop: hop + 1, source: 'route' });
    for (const [aip, mac] of n.arp) await enqueue({ ip: aip, hop: hop + 1, source: 'arp', mac });
  };

  const record = async (ip: string, saved: Saved, source: CandidateSource | 'snmp' | 'ping', responded: boolean, sys?: SystemInfo) => {
    deviceIps.add(ip);
    res.found++;
    if (saved.isNew) res.created++;
    await deps.onResult({ ip, deviceId: saved.id, source, responded, isNew: saved.isNew, changed: saved.changed, sys });
  };

  /** Re-checks the ignored list immediately before every save (known or new IP); typed IPs in manual mode are exempt. */
  const mayInsert = async (ip: string) => {
    if (failed) return false;
    if (ctx.mode === 'manual' && ctx.typed.has(ip)) return true;
    return !(await deps.isIgnored(ip));
  };

  const saveSnmp = async (c: Candidate, hit: ProbeHit) => {
    if (!(await mayInsert(c.ip))) return;
    const saved = await deps.saveSnmp(c.ip, hit, c);
    res.snmpResponders.push({ id: saved.id, ip: c.ip, cred: hit.cred });
    await record(c.ip, saved, 'snmp', true, hit.sys);
    await expand(c.ip, hit.cred, c.hop);
  };

  /** Full probe: SNMP, then ping/TCP, then ARP-only for anything seen in an ARP table. */
  const probeAndSave = async (c: Candidate) => {
    const hit = await attempt('probeSnmp', c.ip, () => deps.probeSnmp(c.ip));
    if (hit) return saveSnmp(c, hit);
    const r: Reach | null = opts.pingSweep ? await attempt('reach', c.ip, () => deps.reach(c.ip)) : null;
    if (r?.up) {
      if (!(await mayInsert(c.ip))) return;
      const saved = await deps.saveReachable(c.ip, r, c);
      if (saved.isNew) res.unmanagedIds.push(saved.id);
      await record(c.ip, saved, 'ping', true);
    } else if (c.source === 'arp' || arpIps.has(c.ip)) {
      if (!(await mayInsert(c.ip))) return;
      const saved = await deps.saveArpOnly(c.ip, c.mac ?? null);
      if (saved.isNew) res.unmanagedIds.push(saved.id);
      await record(c.ip, saved, 'arp', false);
    }
  };

  const handle = async (c: Candidate) => {
    const decision = decide(c, ctx);
    if (decision === 'drop') return;
    res.scanned++;
    if (decision === 'read-only') {
      const hit = await attempt('probeSnmp', c.ip, () => deps.probeSnmp(c.ip));
      if (hit) {
        res.readOnlyRouters.push(c.ip);
        await expand(c.ip, hit.cred, c.hop);
      }
      return;
    }
    const known = await deps.known(c.ip);
    if (!known) return probeAndSave(c);
    deviceIps.add(c.ip);
    if (c.mac) await deps.updateMac(c.ip, c.mac);
    if (!background) return probeAndSave(c); // manual jobs probe everything they are given
    if (known.snmp) {
      if (known.credential) await expand(c.ip, known.credential, c.hop);
    } else if (opts.mode === 'background-active') {
      const hit = await attempt('probeSnmp', c.ip, () => deps.probeSnmp(c.ip));
      if (hit) await saveSnmp(c, hit); // upgrade to SNMP-managed
    }
  };

  const progress = () => deps.onProgress({ scanned: res.scanned, found: res.found, created: res.created, total: seen.size });

  // Hop 0a: known SNMP devices' tables (passive), no probe.
  const sources = opts.knownSources ?? [];
  for (const s of sources) {
    seen.add(s.ip);
    deviceIps.add(s.ip);
  }
  await mapLimit(sources, KNOWN_SOURCE_CONCURRENCY, fatal((s: { ip: string; cred: SnmpCredential }) => expand(s.ip, s.cred, 0)), stop);
  for (const c of opts.start) await enqueue(c);

  while (pending.size > 0 && !stop()) {
    const hop = [...pending.values()];
    pending = new Map();
    await mapLimit(hop, opts.concurrency, fatal(async (c: Candidate) => {
      await handle(c);
      progress();
    }), stop);
  }
  return res;
}
