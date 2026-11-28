import net from 'node:net';
import { config } from '../config.js';
import { query } from '../db/pool.js';
import { expandTargets, mapLimit } from '../utils/cidr.js';
import { logger } from '../utils/logger.js';
import { classifyDevice } from './classify.js';
import { loadCredentials, UNREADABLE_HINT } from './credentials.js';
import { pollDevice, readSystem, resolveLocationId, type SystemInfo } from './poller.js';
import { SnmpSession, toMac, type SnmpCredential } from './snmp/client.js';
import { checkReachability } from './reachability.js';
import { OID } from './snmp/oids.js';

const cancelled = new Set<string>();
const active = new Set<string>();

export function cancelJob(id: string) {
  cancelled.add(id);
}
export function isJobActive(id: string) {
  return active.has(id);
}

/** Try each credential profile in order; return the first that answers. */
async function probe(ip: string, creds: SnmpCredential[]): Promise<{ cred: SnmpCredential; sys: SystemInfo } | null> {
  for (const cred of creds) {
    // Discovery uses a short timeout and no retries so big sweeps stay fast
    const s = new SnmpSession(ip, cred, { timeout: Math.min(config.SNMP_TIMEOUT_MS, 1200), retries: 0 });
    try {
      const sys = await readSystem(s);
      if (sys.sysDescr != null || sys.sysObjectID != null || sys.sysName != null) return { cred, sys };
    } catch {
      /* no answer with this credential */
    } finally {
      s.close();
    }
  }
  return null;
}

async function upsertSnmpDevice(ip: string, cred: SnmpCredential, sys: SystemInfo): Promise<{ id: string; isNew: boolean }> {
  const cls = classifyDevice(sys);
  const locationId = await resolveLocationId(sys.sysLocation);
  const { rows } = await query<{ id: string; is_new: boolean }>(
    `INSERT INTO devices(ip, hostname, sys_name, sys_descr, sys_object_id, sys_contact, sys_location, vendor, device_type,
                         snmp_enabled, credential_id, location_id, status, uptime_seconds, last_seen_at, discovered_via)
     VALUES ($1,$2,$2,$3,$4,$5,$6,$7,$8,TRUE,$9,$10,'up',$11,now(),'snmp-scan')
     ON CONFLICT (ip) DO UPDATE SET
        sys_name=EXCLUDED.sys_name, sys_descr=EXCLUDED.sys_descr, sys_object_id=EXCLUDED.sys_object_id,
        sys_contact=EXCLUDED.sys_contact, sys_location=EXCLUDED.sys_location,
        hostname=COALESCE(devices.hostname, EXCLUDED.hostname),
        vendor=COALESCE(EXCLUDED.vendor, devices.vendor),
        device_type=CASE WHEN devices.device_type='unknown' THEN EXCLUDED.device_type ELSE devices.device_type END,
        snmp_enabled=TRUE, credential_id=EXCLUDED.credential_id,
        location_id=COALESCE(devices.location_id, EXCLUDED.location_id),
        status='up', uptime_seconds=EXCLUDED.uptime_seconds, last_seen_at=now(), updated_at=now()
     RETURNING id, (xmax = 0) AS is_new`,
    [ip, sys.sysName, sys.sysDescr, sys.sysObjectID, sys.sysContact, sys.sysLocation, cls.vendor, cls.type, cred.id, locationId, sys.uptimeSeconds],
  );
  return { id: rows[0].id, isNew: rows[0].is_new };
}

/** Read a device's ARP cache to find neighbours (including hosts without SNMP). */
async function harvestArp(ip: string, cred: SnmpCredential): Promise<Map<string, string | null>> {
  const s = new SnmpSession(ip, cred);
  try {
    const table = await s.subtree(OID.ipNetToMediaPhysAddress, 40);
    const out = new Map<string, string | null>();
    for (const [suffix, value] of table) {
      const neighbourIp = suffix.split('.').slice(1).join('.'); // ifIndex.a.b.c.d
      if (net.isIPv4(neighbourIp) && !neighbourIp.startsWith('127.') && !neighbourIp.endsWith('.255')) {
        out.set(neighbourIp, toMac(value));
      }
    }
    return out;
  } finally {
    s.close();
  }
}

export async function runDiscoveryJob(jobId: string) {
  active.add(jobId);
  const { rows } = await query<{ targets: string[]; credential_ids: number[]; harvest_arp: boolean; ping_sweep: boolean }>(
    'SELECT targets, credential_ids, harvest_arp, ping_sweep FROM discovery_jobs WHERE id=$1',
    [jobId],
  );
  const job = rows[0];
  if (!job) return;

  let scanned = 0;
  let found = 0;
  let created = 0;
  const flush = () =>
    query('UPDATE discovery_jobs SET scanned_hosts=$2, found_devices=$3, new_devices=$4 WHERE id=$1', [jobId, scanned, found, created]);

  try {
    const { creds, unreadable } = await loadCredentials(job.credential_ids);
    const skipped = unreadable.length ? `Skipped profile ${unreadable.map((n) => `"${n}"`).join(', ')}: it ${UNREADABLE_HINT}` : null;
    if (!creds.length) throw new Error(skipped ?? 'No valid SNMP credential profiles selected');
    if (skipped) await query('UPDATE discovery_jobs SET error=$2 WHERE id=$1', [jobId, skipped]);
    const ips = expandTargets(job.targets, config.DISCOVERY_MAX_HOSTS);
    await query(`UPDATE discovery_jobs SET status='running', started_at=now(), total_hosts=$2 WHERE id=$1`, [jobId, ips.length]);
    logger.info({ jobId, hosts: ips.length }, 'discovery started');

    const responders: { ip: string; id: string; cred: SnmpCredential }[] = [];
    const unmanaged = new Map<string, string>(); // ip -> device id (found by ping / ARP, no SNMP)
    const progressTimer = setInterval(() => void flush().catch(() => {}), 1000);

    const scan = async (ip: string) => {
      const hit = await probe(ip, creds);
      if (!hit) {
        // No SNMP answer: is the host alive at all? (ping, then TCP)
        if (job.ping_sweep && !unmanaged.has(ip)) {
          const r = await checkReachability(ip, { timeoutMs: 1000 });
          if (r.up) {
            const { rows: d } = await query<{ id: string; is_new: boolean }>(
              `INSERT INTO devices(ip, snmp_enabled, status, latency_ms, reach_method, discovered_via, last_seen_at, last_polled_at)
               VALUES ($1,FALSE,'up',$2,$3,'ping',now(),now())
               ON CONFLICT (ip) DO UPDATE SET status='up', latency_ms=EXCLUDED.latency_ms, reach_method=EXCLUDED.reach_method,
                 snmp_reachable=CASE WHEN devices.snmp_enabled THEN FALSE ELSE devices.snmp_reachable END,
                 last_seen_at=now(), last_polled_at=now()
               RETURNING id, (xmax = 0) AS is_new`,
              [ip, r.rttMs, r.method],
            );
            unmanaged.set(ip, d[0].id);
            found++;
            if (d[0].is_new) created++;
            await query(
              `INSERT INTO discovery_results(job_id, ip, device_id, responded, is_new, source) VALUES ($1,$2,$3,FALSE,$4,'ping')`,
              [jobId, ip, d[0].id, d[0].is_new],
            );
          }
        }
        scanned++;
        return;
      }
      scanned++;
      const { id, isNew } = await upsertSnmpDevice(ip, hit.cred, hit.sys);
      found++;
      if (isNew) created++;
      responders.push({ ip, id, cred: hit.cred });
      await query(
        `INSERT INTO discovery_results(job_id, ip, device_id, responded, is_new, source, sys_name, sys_descr)
         VALUES ($1,$2,$3,TRUE,$4,'snmp',$5,$6)`,
        [jobId, ip, id, isNew, hit.sys.sysName, hit.sys.sysDescr?.slice(0, 500)],
      );
    };

    try {
      await mapLimit(ips, config.DISCOVERY_CONCURRENCY, scan, () => cancelled.has(jobId));

      // ARP harvesting: neighbours of SNMP devices. Probe unseen ones with SNMP; record the rest as unmanaged.
      if (job.harvest_arp && !cancelled.has(jobId)) {
        const scannedSet = new Set(ips);
        const neighbours = new Map<string, string | null>();
        await mapLimit(responders, 8, async (r) => {
          for (const [nip, mac] of await harvestArp(r.ip, r.cred).catch(() => new Map())) {
            if (!neighbours.has(nip) || mac) neighbours.set(nip, mac);
          }
        });
        const extra = [...neighbours.keys()].filter((ip) => !scannedSet.has(ip)).slice(0, config.DISCOVERY_MAX_HOSTS);
        if (extra.length) {
          await query('UPDATE discovery_jobs SET total_hosts = total_hosts + $2 WHERE id=$1', [jobId, extra.length]);
          await mapLimit(extra, config.DISCOVERY_CONCURRENCY, scan, () => cancelled.has(jobId));
        }

        const snmpIps = new Set(responders.map((r) => r.ip));
        for (const [nip, mac] of neighbours) {
          if (snmpIps.has(nip) || unmanaged.has(nip)) {
            if (mac) await query('UPDATE devices SET mac_address=COALESCE(mac_address,$2) WHERE ip=$1', [nip, mac]);
            continue;
          }
          const { rows: d } = await query<{ id: string; is_new: boolean }>(
            `INSERT INTO devices(ip, mac_address, snmp_enabled, status, discovered_via, last_seen_at)
             VALUES ($1,$2,FALSE,'unknown','arp',now())
             ON CONFLICT (ip) DO UPDATE SET mac_address=COALESCE(EXCLUDED.mac_address, devices.mac_address), last_seen_at=now()
             RETURNING id, (xmax = 0) AS is_new`,
            [nip, mac],
          );
          unmanaged.set(nip, d[0].id);
          found++;
          if (d[0].is_new) created++;
          await query(
            `INSERT INTO discovery_results(job_id, ip, device_id, responded, is_new, source) VALUES ($1,$2,$3,FALSE,$4,'arp')`,
            [jobId, nip, d[0].id, d[0].is_new],
          );
        }
      }
    } finally {
      clearInterval(progressTimer);
    }

    await flush();
    const status = cancelled.has(jobId) ? 'cancelled' : 'completed';
    await query(`UPDATE discovery_jobs SET status=$2, finished_at=now() WHERE id=$1`, [jobId, status]);
    logger.info({ jobId, scanned, found, created, status }, 'discovery finished');

    // Take a first measurement so the UI has data immediately: full SNMP poll for responders,
    // reachability check for ping/ARP-only devices (gives ARP neighbours a real up/down status)
    await mapLimit(responders, config.POLL_CONCURRENCY, async (r) => {
      await pollDevice(r.id, r.cred).catch((err) => logger.warn({ err, ip: r.ip }, 'initial poll failed'));
    });
    await mapLimit([...unmanaged.values()], config.POLL_CONCURRENCY, async (id) => {
      await pollDevice(id).catch((err) => logger.warn({ err, deviceId: id }, 'initial reachability check failed'));
    });
  } catch (err) {
    logger.error({ err, jobId }, 'discovery failed');
    await flush().catch(() => {});
    await query(`UPDATE discovery_jobs SET status='failed', error=$2, finished_at=now() WHERE id=$1`, [jobId, (err as Error).message]);
  } finally {
    active.delete(jobId);
    cancelled.delete(jobId);
  }
}

/** Jobs left "running" by a crash/restart can never finish; mark them failed. */
export async function recoverStaleJobs() {
  await query(
    `UPDATE discovery_jobs SET status='failed', error='Interrupted by server restart', finished_at=now()
      WHERE status IN ('queued','running')`,
  );
}
