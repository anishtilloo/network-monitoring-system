import { config } from '../config.js';
import { pool, query } from '../db/pool.js';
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
  const { rows } = await query<{ id: number }>(
    `SELECT id FROM locations WHERE lower(name)=lower($1)
      UNION ALL
     SELECT id FROM locations WHERE $1 ILIKE '%' || name || '%'
     LIMIT 1`,
    [loc],
  );
  if (rows[0]) return rows[0].id;
  const ins = await query<{ id: number }>(
    'INSERT INTO locations(name) VALUES ($1) ON CONFLICT (name) DO UPDATE SET name=EXCLUDED.name RETURNING id',
    [loc.slice(0, 120)],
  );
  return ins.rows[0].id;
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
  await query(
    `UPDATE devices SET status=$2, latency_ms=$3, reach_method=$4, snmp_reachable=$5, last_polled_at=$6,
            last_seen_at=CASE WHEN $2='up' THEN $6 ELSE last_seen_at END,
            rx_bps=CASE WHEN $2='up' THEN rx_bps END, tx_bps=CASE WHEN $2='up' THEN tx_bps END, updated_at=now()
      WHERE id=$1`,
    [deviceId, r.up ? 'up' : 'down', r.rttMs, r.method, snmpReachable, now],
  );
  await query('INSERT INTO device_metrics(device_id, ts, latency_ms, up) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [
    deviceId, now, r.rttMs, r.up,
  ]);
}

/**
 * Poll one device. Reachability (ping, TCP fallback) decides up/down; SNMP, when configured,
 * adds CPU, memory and interface data. A device that pings but ignores SNMP stays "up".
 */
export async function pollDevice(deviceId: string, credOverride?: SnmpCredential): Promise<PollResult> {
  const { rows } = await query<{ ip: string; credential_id: number | null; location_id: number | null; snmp_enabled: boolean }>(
    'SELECT host(ip) AS ip, credential_id, location_id, snmp_enabled FROM devices WHERE id=$1',
    [deviceId],
  );
  const dev = rows[0];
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
    const prev = await query<{
      if_index: number;
      last_in_octets: string | null;
      last_out_octets: string | null;
      last_counter_hc: boolean | null;
      last_counter_at: Date | null;
    }>('SELECT if_index, last_in_octets::text, last_out_octets::text, last_counter_hc, last_counter_at FROM interfaces WHERE device_id=$1', [
      deviceId,
    ]);
    const prevBy = new Map(prev.rows.map((r) => [r.if_index, r]));

    let rxTotal = 0;
    let txTotal = 0;
    let haveRates = false;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const i of ifaces) {
        const p = prevBy.get(i.ifIndex);
        const secs = p?.last_counter_at ? (now.getTime() - p.last_counter_at.getTime()) / 1000 : 0;
        const pIn = p?.last_in_octets != null ? BigInt(p.last_in_octets) : null;
        const pOut = p?.last_out_octets != null ? BigInt(p.last_out_octets) : null;
        const inBps = rate(pIn, i.inOctets, secs, i.hc, p?.last_counter_hc ?? null, i.speedBps);
        const outBps = rate(pOut, i.outOctets, secs, i.hc, p?.last_counter_hc ?? null, i.speedBps);

        if (i.type !== IF_TYPE_LOOPBACK && (inBps != null || outBps != null)) {
          haveRates = true;
          rxTotal += inBps ?? 0;
          txTotal += outBps ?? 0;
        }

        const { rows: ir } = await client.query<{ id: number }>(
          `INSERT INTO interfaces(device_id, if_index, name, descr, alias, mac_address, speed_bps, admin_status, oper_status,
                                  in_bps, out_bps, last_in_octets, last_out_octets, last_counter_hc, last_counter_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,now())
           ON CONFLICT (device_id, if_index) DO UPDATE SET
             name=EXCLUDED.name, descr=EXCLUDED.descr, alias=EXCLUDED.alias, mac_address=EXCLUDED.mac_address,
             speed_bps=EXCLUDED.speed_bps, admin_status=EXCLUDED.admin_status, oper_status=EXCLUDED.oper_status,
             in_bps=EXCLUDED.in_bps, out_bps=EXCLUDED.out_bps, last_in_octets=EXCLUDED.last_in_octets,
             last_out_octets=EXCLUDED.last_out_octets, last_counter_hc=EXCLUDED.last_counter_hc,
             last_counter_at=EXCLUDED.last_counter_at, updated_at=now()
           RETURNING id`,
          [
            deviceId, i.ifIndex, i.name, i.descr, i.alias, i.mac, i.speedBps, i.admin, i.oper,
            inBps, outBps, i.inOctets?.toString() ?? null, i.outOctets?.toString() ?? null, i.hc, now,
          ],
        );
        if (inBps != null || outBps != null) {
          await client.query(
            `INSERT INTO interface_metrics(interface_id, ts, in_bps, out_bps, in_errors, out_errors)
             VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
            [ir[0].id, now, inBps, outBps, i.inErrors, i.outErrors],
          );
        }
      }
      // Drop interfaces that disappeared from the agent
      if (ifaces.length) {
        await client.query('DELETE FROM interfaces WHERE device_id=$1 AND NOT (if_index = ANY($2::int[]))', [
          deviceId,
          ifaces.map((i) => i.ifIndex),
        ]);
      }

      const memPct = mem && mem.total ? (mem.used / mem.total) * 100 : null;
      const rx = haveRates ? rxTotal : null;
      const tx = haveRates ? txTotal : null;
      await client.query(
        `INSERT INTO device_metrics(device_id, ts, cpu_pct, mem_pct, mem_used_bytes, mem_total_bytes, rx_bps, tx_bps, latency_ms, up)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,TRUE) ON CONFLICT DO NOTHING`,
        [deviceId, now, cpu, memPct, mem?.used ?? null, mem?.total ?? null, rx, tx, latencyMs],
      );

      const cls = classifyDevice(sys);
      const locationId = dev.location_id ?? (await resolveLocationId(sys.sysLocation));
      await client.query(
        `UPDATE devices SET status='up', sys_name=$2, sys_descr=$3, sys_object_id=$4, sys_contact=$5, sys_location=$6,
                hostname=COALESCE(hostname, $2), vendor=COALESCE($7, vendor),
                device_type=CASE WHEN device_type='unknown' THEN $8 ELSE device_type END,
                snmp_reachable=TRUE, reach_method='snmp', uptime_seconds=$9, cpu_pct=$10, mem_pct=$11, rx_bps=$12, tx_bps=$13, latency_ms=$14,
                location_id=$15, credential_id=COALESCE(credential_id, $16),
                last_polled_at=$17, last_seen_at=$17, updated_at=now()
          WHERE id=$1`,
        [
          deviceId, sys.sysName, sys.sysDescr, sys.sysObjectID, sys.sysContact, sys.sysLocation,
          cls.vendor, cls.type, sys.uptimeSeconds, cpu, memPct, rx, tx, latencyMs, locationId, cred.id, now,
        ],
      );
      await client.query('COMMIT');
      void reachP.catch(() => {});
      return { deviceId, up: true, mode: 'snmp', snmp: true, cpu, memPct, rxBps: rx, txBps: tx, latencyMs, interfaces: ifaces.length };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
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
    const { rows } = await query<{ id: string }>(
      'SELECT id FROM devices ORDER BY last_polled_at NULLS FIRST',
    );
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
  const days = config.METRICS_RETENTION_DAYS;
  const a = await query(`DELETE FROM device_metrics WHERE ts < now() - make_interval(days => $1)`, [days]);
  const b = await query(`DELETE FROM interface_metrics WHERE ts < now() - make_interval(days => $1)`, [days]);
  await query(`DELETE FROM refresh_tokens WHERE expires_at < now() - interval '1 day'`);
  if (a.rowCount || b.rowCount) logger.info({ device: a.rowCount, iface: b.rowCount }, 'pruned old metrics');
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
