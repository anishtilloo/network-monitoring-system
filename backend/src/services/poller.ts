import { config } from '../config.js';
import { prisma, type Prisma } from '../db/prisma.js';
import { mapLimit } from '../utils/cidr.js';
import { logger } from '../utils/logger.js';
import { getCredential } from './credentials.js';
import { SnmpSession, isTimeout, toBigInt, toMac, toNum, toStr, type SnmpCredential } from './snmp/client.js';
import { IF_OPER_STATUS, OID } from './snmp/oids.js';
import { classifyDevice } from './classify.js';
import { checkReachability, type Reachability } from './reachability.js';

const IF_TYPE_LOOPBACK = 24;
const TWO_32 = 2n ** 32n;

export interface SystemInfo {
  sysDescr: string | null;
  sysObjectID: string | null;
  sysName: string | null;
  sysContact: string | null;
  sysLocation: string | null;
  sysServices: number | null;
  uptimeSeconds: number | null;
}

export async function readSystem(s: SnmpSession): Promise<SystemInfo> {
  const r = await s.getSafe([OID.sysDescr, OID.sysObjectID, OID.sysUpTime, OID.sysContact, OID.sysName, OID.sysLocation, OID.sysServices]);
  const ticks = toNum(r[OID.sysUpTime]);
  return {
    sysDescr: toStr(r[OID.sysDescr]),
    sysObjectID: toStr(r[OID.sysObjectID]),
    sysName: toStr(r[OID.sysName]),
    sysContact: toStr(r[OID.sysContact]),
    sysLocation: toStr(r[OID.sysLocation]),
    sysServices: toNum(r[OID.sysServices]),
    uptimeSeconds: ticks != null ? Math.floor(ticks / 100) : null,
  };
}

/** CPU %: HOST-RESOURCES average, then UCD (Linux), then Cisco. */
// Previous raw UCD CPU tick counters per device (for agents that only expose raw counters)
const cpuTicks = new Map<string, { busy: bigint; total: bigint }>();

async function readCpu(s: SnmpSession, deviceId: string): Promise<number | null> {
  const hr = [...(await s.subtree(OID.hrProcessorLoad)).values()].map(toNum).filter((n): n is number => n != null);
  if (hr.length) return hr.reduce((a, b) => a + b, 0) / hr.length;

  const ucd = await s.getSafe([OID.ssCpuIdle]).catch(() => ({}) as Record<string, null>);
  const idle = toNum(ucd[OID.ssCpuIdle]);
  if (idle != null) return 100 - idle;

  const cisco = [...(await s.subtree(OID.cpmCPUTotal1minRev)).values()].map(toNum).filter((n): n is number => n != null);
  if (cisco.length) return cisco.reduce((a, b) => a + b, 0) / cisco.length;

  // Raw UCD tick counters: utilisation = Δbusy / Δtotal between two polls
  const raw = await s.subtree(OID.ssCpuRawBase);
  const tick = (n: number) => toBigInt(raw.get(`${n}.0`)) ?? 0n;
  const idleTicks = tick(53) + tick(54); // idle + iowait
  const busyTicks = tick(50) + tick(51) + tick(52) + tick(55) + tick(56) + tick(61) + tick(64);
  const total = idleTicks + busyTicks;
  if (total === 0n) return null;
  const prev = cpuTicks.get(deviceId);
  cpuTicks.set(deviceId, { busy: busyTicks, total });
  if (!prev || total <= prev.total || busyTicks < prev.busy) return null;
  return (Number(busyTicks - prev.busy) / Number(total - prev.total)) * 100;
}

/** Memory: UCD (excludes buffers/cache), then hrStorageRam, then Cisco memory pools. */
async function readMemory(s: SnmpSession): Promise<{ used: number; total: number } | null> {
  const ucd = await s.getSafe([OID.memTotalReal, OID.memAvailReal, OID.memBuffer, OID.memCached]).catch(() => ({}) as Record<string, null>);
  const total = toNum(ucd[OID.memTotalReal]);
  const avail = toNum(ucd[OID.memAvailReal]);
  if (total && avail != null) {
    const free = avail + (toNum(ucd[OID.memBuffer]) ?? 0) + (toNum(ucd[OID.memCached]) ?? 0);
    return { total: total * 1024, used: Math.max(0, total - Math.min(free, total)) * 1024 };
  }

  const [types, units, sizes, used] = await Promise.all([
    s.subtree(OID.hrStorageType),
    s.subtree(OID.hrStorageAllocationUnits),
    s.subtree(OID.hrStorageSize),
    s.subtree(OID.hrStorageUsed),
  ]);
  for (const [idx, type] of types) {
    if (toStr(type) === OID.hrStorageRam) {
      const u = toNum(units.get(idx)) ?? 1;
      const sz = toNum(sizes.get(idx));
      const us = toNum(used.get(idx));
      if (sz) return { total: sz * u, used: (us ?? 0) * u };
    }
  }

  const [cUsed, cFree] = await Promise.all([s.subtree(OID.ciscoMemoryPoolUsed), s.subtree(OID.ciscoMemoryPoolFree)]);
  if (cUsed.size) {
    const usedSum = [...cUsed.values()].reduce<number>((a, v) => a + (toNum(v) ?? 0), 0);
    const freeSum = [...cFree.values()].reduce<number>((a, v) => a + (toNum(v) ?? 0), 0);
    return { total: usedSum + freeSum, used: usedSum };
  }
  return null;
}

interface IfSample {
  ifIndex: number;
  name: string | null;
  descr: string | null;
  alias: string | null;
  type: number | null;
  mac: string | null;
  speedBps: number | null;
  admin: string | null;
  oper: string | null;
  inOctets: bigint | null;
  outOctets: bigint | null;
  hc: boolean;
  inErrors: number | null;
  outErrors: number | null;
}

async function readInterfaces(s: SnmpSession): Promise<IfSample[]> {
  const cols = [
    OID.ifDescr, OID.ifType, OID.ifSpeed, OID.ifPhysAddress, OID.ifAdminStatus, OID.ifOperStatus,
    OID.ifInOctets, OID.ifInErrors, OID.ifOutOctets, OID.ifOutErrors,
    OID.ifName, OID.ifHCInOctets, OID.ifHCOutOctets, OID.ifHighSpeed, OID.ifAlias,
  ] as const;
  const results = await Promise.all(cols.map((c) => s.subtree(c)));
  const m = Object.fromEntries(cols.map((c, i) => [c, results[i]])) as Record<(typeof cols)[number], Map<string, any>>;

  const out: IfSample[] = [];
  for (const idx of m[OID.ifDescr].keys()) {
    const hcIn = toBigInt(m[OID.ifHCInOctets].get(idx));
    const hcOut = toBigInt(m[OID.ifHCOutOctets].get(idx));
    const hc = hcIn != null && hcOut != null;
    const highSpeed = toNum(m[OID.ifHighSpeed].get(idx));
    const speed = toNum(m[OID.ifSpeed].get(idx));
    out.push({
      ifIndex: Number(idx),
      descr: toStr(m[OID.ifDescr].get(idx)),
      name: toStr(m[OID.ifName].get(idx)),
      alias: toStr(m[OID.ifAlias].get(idx)) || null,
      type: toNum(m[OID.ifType].get(idx)),
      mac: toMac(m[OID.ifPhysAddress].get(idx)),
      speedBps: highSpeed ? highSpeed * 1_000_000 : speed,
      admin: IF_OPER_STATUS[toNum(m[OID.ifAdminStatus].get(idx)) ?? 0] ?? null,
      oper: IF_OPER_STATUS[toNum(m[OID.ifOperStatus].get(idx)) ?? 0] ?? null,
      inOctets: hc ? hcIn : toBigInt(m[OID.ifInOctets].get(idx)),
      outOctets: hc ? hcOut : toBigInt(m[OID.ifOutOctets].get(idx)),
      hc,
      inErrors: toNum(m[OID.ifInErrors].get(idx)),
      outErrors: toNum(m[OID.ifOutErrors].get(idx)),
    });
  }
  return out;
}

/** Bits/sec from two counter readings, handling 32-bit wrap and resets. */
export function rate(
  prev: bigint | null,
  cur: bigint | null,
  seconds: number,
  hc: boolean,
  prevHc: boolean | null,
  speedBps: number | null,
): number | null {
  if (prev == null || cur == null || seconds <= 0 || prevHc !== hc) return null;
  let delta = cur - prev;
  if (delta < 0n) {
    if (!hc && prev < TWO_32) delta += TWO_32; // 32-bit counter wrapped
    else return null; // device rebooted / counter reset
  }
  const bps = (Number(delta) * 8) / seconds;
  if (speedBps && bps > speedBps * 1.5) return null; // implausible -> reset
  return bps;
}

/** Link a device to a location by matching sysLocation; auto-creates the site if new. */
export async function resolveLocationId(sysLocation: string | null): Promise<number | null> {
  const loc = sysLocation?.trim();
  if (!loc || /^(unknown|sitting on the dock of the bay|not set)$/i.test(loc)) return null;
  const exact = await prisma.location.findFirst({
    where: { name: { equals: loc, mode: 'insensitive' } },
    select: { id: true },
  });
  if (exact) return exact.id;
  // Otherwise an existing site whose name appears inside sysLocation ("Mumbai Office, rack 4" -> "Mumbai Office")
  const lower = loc.toLowerCase();
  const sites = await prisma.location.findMany({ select: { id: true, name: true }, orderBy: { id: 'asc' } });
  const partial = sites.find((l) => l.name && lower.includes(l.name.toLowerCase()));
  if (partial) return partial.id;
  const name = loc.slice(0, 120);
  const created = await prisma.location.upsert({ where: { name }, create: { name }, update: {}, select: { id: true } });
  return created.id;
}

export interface PollResult {
  deviceId: string;
  up: boolean;
  cpu?: number | null;
  memPct?: number | null;
  rxBps?: number | null;
  txBps?: number | null;
  latencyMs?: number;
  interfaces?: number;
  mode?: 'snmp' | 'reachability';
  snmp?: boolean;
  error?: string;
}

/** Record a reachability-only result (no SNMP data). */
async function recordReachability(deviceId: string, r: Reachability, snmpReachable: boolean | null) {
  const now = new Date();
  await prisma.device.update({
    where: { id: deviceId },
    data: {
      status: r.up ? 'up' : 'down',
      latency_ms: r.rttMs,
      reach_method: r.method,
      snmp_reachable: snmpReachable,
      last_polled_at: now,
      updated_at: now,
      // Up: refresh last-seen and keep the last traffic figures. Down: traffic is unknown.
      ...(r.up ? { last_seen_at: now } : { rx_bps: null, tx_bps: null }),
    },
    select: { id: true },
  });
  await prisma.deviceMetric.createMany({
    data: [{ device_id: deviceId, ts: now, latency_ms: r.rttMs, up: r.up }],
    skipDuplicates: true,
  });
}

/**
 * Poll one device. Reachability (ping, TCP fallback) decides up/down; SNMP, when configured,
 * adds CPU, memory and interface data. A device that pings but ignores SNMP stays "up".
 */
export async function pollDevice(deviceId: string, credOverride?: SnmpCredential): Promise<PollResult> {
  const dev = await prisma.device.findUnique({
    where: { id: deviceId },
    select: { ip: true, credential_id: true, location_id: true, snmp_enabled: true, hostname: true, device_type: true },
  });
  if (!dev) return { deviceId, up: false, error: 'not found' };
  const reachP = checkReachability(dev.ip);

  const wantsSnmp = !!credOverride || (dev.snmp_enabled && !!dev.credential_id);
  const cred = credOverride ?? (wantsSnmp && dev.credential_id ? await getCredential(dev.credential_id) : null);
  if (!wantsSnmp || !cred) {
    const r = await reachP;
    await recordReachability(deviceId, r, null);
    return {
      deviceId,
      up: r.up,
      latencyMs: r.rttMs ?? undefined,
      mode: 'reachability',
      error: wantsSnmp
        ? 'the assigned SNMP credential cannot be decrypted (APP_ENCRYPTION_KEY changed); re-enter its secret'
        : r.up ? undefined : 'no reply to ping or TCP probes',
    };
  }

  const s = new SnmpSession(dev.ip, cred);
  try {
    const t0 = performance.now();
    let sys: SystemInfo;
    try {
      sys = await readSystem(s);
    } catch (err) {
      const r = await reachP;
      await recordReachability(deviceId, r, r.up ? false : null);
      const why = isTimeout(err) ? 'timeout' : (err as Error).message;
      return r.up
        ? { deviceId, up: true, latencyMs: r.rttMs ?? undefined, mode: 'reachability', snmp: false,
            error: `online (${r.method} ${r.rttMs} ms) but not answering SNMP (${why}): SNMP is disabled on the device, the credential is wrong, or UDP 161 is blocked` }
        : { deviceId, up: false, error: `no reply to ping, TCP or SNMP (${why})` };
    }
    const latencyMs = Math.round((performance.now() - t0) * 10) / 10;

    const [cpu, mem, ifaces] = await Promise.all([
      readCpu(s, deviceId).catch(() => null),
      readMemory(s).catch(() => null),
      readInterfaces(s).catch(() => [] as IfSample[]),
    ]);
    const now = new Date();

    // Previous counters for rate calculation
    const prev = await prisma.interface.findMany({
      where: { device_id: deviceId },
      select: { if_index: true, last_in_octets: true, last_out_octets: true, last_counter_hc: true, last_counter_at: true },
    });
    const prevBy = new Map(prev.map((r) => [r.if_index, r]));
    const toBig = (d: Prisma.Decimal | null) => (d != null ? BigInt(d.toFixed()) : null);

    const cls = classifyDevice(sys);
    // Resolved before the transaction so it never waits on a second pool connection
    const locationId = dev.location_id ?? (await resolveLocationId(sys.sysLocation));
    const memPct = mem && mem.total ? (mem.used / mem.total) * 100 : null;

    let rxTotal = 0;
    let txTotal = 0;
    let haveRates = false;
    await prisma.$transaction(
      async (tx) => {
        const ifMetrics: Prisma.InterfaceMetricCreateManyInput[] = [];
        for (const i of ifaces) {
          const p = prevBy.get(i.ifIndex);
          const secs = p?.last_counter_at ? (now.getTime() - p.last_counter_at.getTime()) / 1000 : 0;
          const inBps = rate(toBig(p?.last_in_octets ?? null), i.inOctets, secs, i.hc, p?.last_counter_hc ?? null, i.speedBps);
          const outBps = rate(toBig(p?.last_out_octets ?? null), i.outOctets, secs, i.hc, p?.last_counter_hc ?? null, i.speedBps);

          if (i.type !== IF_TYPE_LOOPBACK && (inBps != null || outBps != null)) {
            haveRates = true;
            rxTotal += inBps ?? 0;
            txTotal += outBps ?? 0;
          }

          const fields = {
            name: i.name,
            descr: i.descr,
            alias: i.alias,
            mac_address: i.mac,
            speed_bps: i.speedBps,
            admin_status: i.admin,
            oper_status: i.oper,
            in_bps: inBps,
            out_bps: outBps,
            last_in_octets: i.inOctets?.toString() ?? null,
            last_out_octets: i.outOctets?.toString() ?? null,
            last_counter_hc: i.hc,
            last_counter_at: now,
            updated_at: now,
          };
          const { id: interfaceId } = await tx.interface.upsert({
            where: { device_id_if_index: { device_id: deviceId, if_index: i.ifIndex } },
            create: { ...fields, device_id: deviceId, if_index: i.ifIndex },
            update: fields,
            select: { id: true },
          });
          if (inBps != null || outBps != null) {
            ifMetrics.push({
              interface_id: interfaceId,
              ts: now,
              in_bps: inBps,
              out_bps: outBps,
              in_errors: i.inErrors,
              out_errors: i.outErrors,
            });
          }
        }
        if (ifMetrics.length) await tx.interfaceMetric.createMany({ data: ifMetrics, skipDuplicates: true });
        // Drop interfaces that disappeared from the agent
        if (ifaces.length) {
          await tx.interface.deleteMany({
            where: { device_id: deviceId, if_index: { notIn: ifaces.map((i) => i.ifIndex) } },
          });
        }

        const rx = haveRates ? rxTotal : null;
        const tx_ = haveRates ? txTotal : null;
        await tx.deviceMetric.createMany({
          data: [
            {
              device_id: deviceId,
              ts: now,
              cpu_pct: cpu,
              mem_pct: memPct,
              mem_used_bytes: mem ? Math.round(mem.used) : null,
              mem_total_bytes: mem ? Math.round(mem.total) : null,
              rx_bps: rx,
              tx_bps: tx_,
              latency_ms: latencyMs,
              up: true,
            },
          ],
          skipDuplicates: true,
        });

        await tx.device.update({
          where: { id: deviceId },
          data: {
            status: 'up',
            sys_name: sys.sysName,
            sys_descr: sys.sysDescr,
            sys_object_id: sys.sysObjectID,
            sys_contact: sys.sysContact,
            sys_location: sys.sysLocation,
            hostname: dev.hostname ?? sys.sysName,
            vendor: cls.vendor ?? undefined,
            device_type: dev.device_type === 'unknown' ? cls.type : undefined,
            snmp_reachable: true,
            reach_method: 'snmp',
            uptime_seconds: sys.uptimeSeconds,
            cpu_pct: cpu,
            mem_pct: memPct,
            rx_bps: rx,
            tx_bps: tx_,
            latency_ms: latencyMs,
            location_id: locationId,
            credential_id: dev.credential_id ?? cred.id,
            last_polled_at: now,
            last_seen_at: now,
            updated_at: now,
          },
          select: { id: true },
        });
      },
      { timeout: 30_000 },
    );
    void reachP.catch(() => {});
    const rx = haveRates ? rxTotal : null;
    const tx = haveRates ? txTotal : null;
    return { deviceId, up: true, mode: 'snmp', snmp: true, cpu, memPct, rxBps: rx, txBps: tx, latencyMs, interfaces: ifaces.length };
  } finally {
    s.close();
  }
}

// ---------- scheduler ----------

let running = false;
let timer: NodeJS.Timeout | undefined;
let retentionTimer: NodeJS.Timeout | undefined;

export async function pollAll() {
  if (running) {
    logger.warn('previous poll cycle still running; skipping');
    return;
  }
  running = true;
  const started = Date.now();
  try {
    const rows = await prisma.device.findMany({
      select: { id: true },
      orderBy: { last_polled_at: { sort: 'asc', nulls: 'first' } },
    });
    let up = 0;
    await mapLimit(rows, config.POLL_CONCURRENCY, async ({ id }) => {
      try {
        const r = await pollDevice(id);
        if (r.up) up++;
      } catch (err) {
        logger.error({ err, deviceId: id }, 'poll failed');
      }
    });
    logger.info({ devices: rows.length, up, ms: Date.now() - started }, 'poll cycle complete');
  } finally {
    running = false;
  }
}

async function enforceRetention() {
  const DAY = 24 * 3600 * 1000;
  const cutoff = new Date(Date.now() - config.METRICS_RETENTION_DAYS * DAY);
  const a = await prisma.deviceMetric.deleteMany({ where: { ts: { lt: cutoff } } });
  const b = await prisma.interfaceMetric.deleteMany({ where: { ts: { lt: cutoff } } });
  await prisma.refreshToken.deleteMany({ where: { expires_at: { lt: new Date(Date.now() - DAY) } } });
  if (a.count || b.count) logger.info({ device: a.count, iface: b.count }, 'pruned old metrics');
}

export function startPoller() {
  const intervalMs = config.POLL_INTERVAL_SECONDS * 1000;
  logger.info({ intervalSeconds: config.POLL_INTERVAL_SECONDS }, 'poller started');
  setTimeout(() => void pollAll(), 3000);
  timer = setInterval(() => void pollAll(), intervalMs);
  retentionTimer = setInterval(() => void enforceRetention().catch((e) => logger.error(e)), 3600 * 1000);
}

export function stopPoller() {
  clearInterval(timer);
  clearInterval(retentionTimer);
}
