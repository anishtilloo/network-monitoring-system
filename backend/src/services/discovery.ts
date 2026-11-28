import net from 'node:net';
import { config } from '../config.js';
import { isUniqueViolation, prisma, type Prisma } from '../db/prisma.js';
import type { Device } from '../generated/prisma/client.js';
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

/**
 * Create the device for `ip`, or update the existing one with changes derived from its current
 * values (Prisma's upsert cannot reference the existing row). Reports whether it was created.
 */
async function upsertDeviceByIp(
  ip: string,
  create: Omit<Prisma.DeviceUncheckedCreateInput, 'ip'>,
  update: (existing: Device) => Prisma.DeviceUncheckedUpdateInput,
): Promise<{ id: string; isNew: boolean }> {
  for (let attempt = 0; ; attempt++) {
    const existing = await prisma.device.findUnique({ where: { ip } });
    if (existing) {
      await prisma.device.update({ where: { id: existing.id }, data: update(existing), select: { id: true } });
      return { id: existing.id, isNew: false };
    }
    try {
      const { id } = await prisma.device.create({ data: { ...create, ip }, select: { id: true } });
      return { id, isNew: true };
    } catch (err) {
      // A concurrent scan inserted the same IP in between: retry once as an update
      if (!isUniqueViolation(err) || attempt > 0) throw err;
    }
  }
}

async function upsertSnmpDevice(ip: string, cred: SnmpCredential, sys: SystemInfo) {
  const cls = classifyDevice(sys);
  const locationId = await resolveLocationId(sys.sysLocation);
  const now = new Date();
  const system = {
    sys_name: sys.sysName,
    sys_descr: sys.sysDescr,
    sys_object_id: sys.sysObjectID,
    sys_contact: sys.sysContact,
    sys_location: sys.sysLocation,
  };
  return upsertDeviceByIp(
    ip,
    {
      ...system,
      hostname: sys.sysName,
      vendor: cls.vendor,
      device_type: cls.type,
      snmp_enabled: true,
      credential_id: cred.id,
      location_id: locationId,
      status: 'up',
      uptime_seconds: sys.uptimeSeconds,
      last_seen_at: now,
      discovered_via: 'snmp-scan',
    },
    (d) => ({
      ...system,
      hostname: d.hostname ?? sys.sysName,
      vendor: cls.vendor ?? undefined,
      device_type: d.device_type === 'unknown' ? cls.type : undefined,
      snmp_enabled: true,
      credential_id: cred.id,
      location_id: d.location_id ?? locationId,
      status: 'up',
      uptime_seconds: sys.uptimeSeconds,
      last_seen_at: now,
      updated_at: now,
    }),
  );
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
  const job = await prisma.discoveryJob.findUnique({
    where: { id: jobId },
    select: { targets: true, credential_ids: true, harvest_arp: true, ping_sweep: true },
  });
  if (!job) return;
  const updateJob = (data: Prisma.DiscoveryJobUpdateInput) => prisma.discoveryJob.update({ where: { id: jobId }, data });
  const recordResult = (data: Omit<Prisma.DiscoveryResultUncheckedCreateInput, 'job_id'>) =>
    prisma.discoveryResult.create({ data: { ...data, job_id: jobId } });

  let scanned = 0;
  let found = 0;
  let created = 0;
  const flush = () => updateJob({ scanned_hosts: scanned, found_devices: found, new_devices: created });

  try {
    const { creds, unreadable } = await loadCredentials(job.credential_ids);
    const skipped = unreadable.length ? `Skipped profile ${unreadable.map((n) => `"${n}"`).join(', ')}: it ${UNREADABLE_HINT}` : null;
    if (!creds.length) throw new Error(skipped ?? 'No valid SNMP credential profiles selected');
    if (skipped) await updateJob({ error: skipped });
    const ips = expandTargets(job.targets, config.DISCOVERY_MAX_HOSTS);
    await updateJob({ status: 'running', started_at: new Date(), total_hosts: ips.length });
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
            const now = new Date();
            const seen = { status: 'up', latency_ms: r.rttMs, reach_method: r.method, last_seen_at: now, last_polled_at: now };
            const d = await upsertDeviceByIp(ip, { ...seen, snmp_enabled: false, discovered_via: 'ping' }, (existing) => ({
              ...seen,
              // An SNMP-managed device that only answers ping: online, but SNMP is silent
              snmp_reachable: existing.snmp_enabled ? false : undefined,
            }));
            unmanaged.set(ip, d.id);
            found++;
            if (d.isNew) created++;
            await recordResult({ ip, device_id: d.id, responded: false, is_new: d.isNew, source: 'ping' });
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
      await recordResult({
        ip,
        device_id: id,
        responded: true,
        is_new: isNew,
        source: 'snmp',
        sys_name: hit.sys.sysName,
        sys_descr: hit.sys.sysDescr?.slice(0, 500),
      });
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
          await updateJob({ total_hosts: { increment: extra.length } });
          await mapLimit(extra, config.DISCOVERY_CONCURRENCY, scan, () => cancelled.has(jobId));
        }

        const snmpIps = new Set(responders.map((r) => r.ip));
        for (const [nip, mac] of neighbours) {
          if (snmpIps.has(nip) || unmanaged.has(nip)) {
            if (mac) await prisma.device.updateMany({ where: { ip: nip, mac_address: null }, data: { mac_address: mac } });
            continue;
          }
          const now = new Date();
          const d = await upsertDeviceByIp(
            nip,
            { mac_address: mac, snmp_enabled: false, status: 'unknown', discovered_via: 'arp', last_seen_at: now },
            () => ({ mac_address: mac ?? undefined, last_seen_at: now }),
          );
          unmanaged.set(nip, d.id);
          found++;
          if (d.isNew) created++;
          await recordResult({ ip: nip, device_id: d.id, responded: false, is_new: d.isNew, source: 'arp' });
        }
      }
    } finally {
      clearInterval(progressTimer);
    }

    await flush();
    const status = cancelled.has(jobId) ? 'cancelled' : 'completed';
    await updateJob({ status, finished_at: new Date() });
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
