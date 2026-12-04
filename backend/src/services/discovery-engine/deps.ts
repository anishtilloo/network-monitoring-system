import { config } from '../../config.js';
import { isUniqueViolation, prisma, type Prisma } from '../../db/prisma.js';
import type { Device } from '../../generated/prisma/client.js';
import { logger } from '../../utils/logger.js';
import { classifyDevice } from '../classify.js';
import { getCredential } from '../credentials.js';
import { readSystem, resolveLocationId, type SystemInfo } from '../poller.js';
import { checkReachability, DISCOVERY_REACH_OPTS } from '../reachability.js';
import { SnmpSession, type SnmpCredential } from '../snmp/client.js';
import { reverseLookup } from './dns.js';
import type { Candidate } from './filter.js';
import { readNeighbours } from './neighbours.js';
import type { PipelineDeps, ProbeHit } from './pipeline.js';

export type DepsContext = {
  jobId: string;
  trigger: 'manual' | 'passive' | 'active';
  creds: SnmpCredential[];
  resolveDns: boolean;
  dnsServers: string[];
  /** Targets and seeds typed by the user (manual jobs); saving one removes its ignore row. */
  typed: Set<string>;
};

type Saved = { id: string; isNew: boolean; changed: boolean };

/** Try each credential profile in order; return the first that answers. */
export async function probe(ip: string, creds: SnmpCredential[]): Promise<ProbeHit | null> {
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
 * values (Prisma's upsert cannot reference the existing row). Returns the previous row (null when created).
 */
async function upsertDeviceByIp(
  ip: string,
  create: Omit<Prisma.DeviceUncheckedCreateInput, 'ip'>,
  update: (existing: Device) => Prisma.DeviceUncheckedUpdateInput,
): Promise<{ id: string; isNew: boolean; existing: Device | null }> {
  for (let attempt = 0; ; attempt++) {
    const existing = await prisma.device.findUnique({ where: { ip } });
    if (existing) {
      await prisma.device.update({ where: { id: existing.id }, data: update(existing), select: { id: true } });
      return { id: existing.id, isNew: false, existing };
    }
    try {
      const { id } = await prisma.device.create({ data: { ...create, ip }, select: { id: true } });
      return { id, isNew: true, existing: null };
    } catch (err) {
      // A concurrent scan inserted the same IP in between: retry once as an update
      if (!isUniqueViolation(err) || attempt > 0) throw err;
    }
  }
}

/**
 * Hostname for a device being saved from an SNMP answer. SNMP sysName has priority over a
 * DNS-derived hostname: when a not-yet-SNMP device's hostname equals its dns_name (set by the
 * reverse-DNS step), it counts as unset. Any other hostname (user-entered, earlier sysName) is kept.
 */
export function snmpHostname(
  existing: { hostname: string | null; dns_name: string | null; snmp_enabled: boolean },
  sysName: string | null,
): string | null {
  const dnsDerived = !existing.snmp_enabled && existing.hostname != null && existing.hostname === existing.dns_name;
  if (existing.hostname == null || dnsDerived) return sysName ?? existing.hostname;
  return existing.hostname;
}

/** `discovered_via` for a newly created device: seeds and route next-hops are labelled, others keep today's value. */
const viaFor = (c: Candidate, fallback: string) => (c.source === 'seed' ? 'seed' : c.source === 'route' ? 'route' : fallback);

async function upsertSnmpDevice(ip: string, cred: SnmpCredential, sys: SystemInfo, via: string) {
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
      snmp_reachable: true,
      reach_method: 'snmp',
      credential_id: cred.id,
      location_id: locationId,
      status: 'up',
      uptime_seconds: sys.uptimeSeconds,
      last_seen_at: now,
      discovered_via: via,
    },
    (d) => ({
      ...system,
      hostname: snmpHostname(d, sys.sysName),
      vendor: cls.vendor ?? undefined,
      device_type: d.device_type === 'unknown' ? cls.type : undefined,
      snmp_enabled: true,
      // SNMP just answered: without this, background runs keep reporting the device as "changed" until the poller runs
      snmp_reachable: true,
      reach_method: 'snmp',
      credential_id: cred.id,
      location_id: d.location_id ?? locationId,
      status: 'up',
      uptime_seconds: sys.uptimeSeconds,
      last_seen_at: now,
      updated_at: now,
    }),
  );
}

/** The real Prisma/SNMP side of the discovery pipeline. `onProgress`/`shouldStop` are no-ops: callers override them. */
export function buildDeps(ctx: DepsContext): PipelineDeps {
  const credById = new Map(ctx.creds.map((c) => [c.id, c]));

  /** Post-save bookkeeping: un-ignore typed IPs, then reverse DNS. Never fails the save. */
  const afterSave = async (ip: string, id: string) => {
    if (ctx.typed.has(ip)) await prisma.discoveryIgnoredIp.deleteMany({ where: { ip } });
    if (!ctx.resolveDns) return;
    try {
      const name = await reverseLookup(ip, ctx.dnsServers);
      if (!name) return;
      await prisma.device.update({ where: { id }, data: { dns_name: name }, select: { id: true } });
      // Non-SNMP devices otherwise show as a bare IP: use the DNS name as hostname when there is none
      await prisma.device.updateMany({ where: { id, hostname: null, snmp_enabled: false }, data: { hostname: name } });
    } catch (err) {
      logger.debug({ ip, err: err instanceof Error ? err.message : String(err) }, 'reverse DNS update failed');
    }
  };

  return {
    async known(ip) {
      const d = await prisma.device.findUnique({ where: { ip }, select: { id: true, snmp_enabled: true, credential_id: true } });
      if (!d) return null;
      let credential: SnmpCredential | null = null;
      if (d.snmp_enabled && d.credential_id != null) {
        credential = credById.get(d.credential_id) ?? (await getCredential(d.credential_id));
      }
      return { id: d.id, snmp: d.snmp_enabled, credential };
    },

    async isIgnored(ip) {
      return (await prisma.discoveryIgnoredIp.findUnique({ where: { ip }, select: { ip: true } })) != null;
    },

    probeSnmp: (ip) => probe(ip, ctx.creds),

    reach: (ip) => checkReachability(ip, DISCOVERY_REACH_OPTS),

    async readNeighbours(ip, cred) {
      const s = new SnmpSession(ip, cred);
      try {
        return await readNeighbours(s, ip);
      } finally {
        s.close();
      }
    },

    async saveSnmp(ip, hit, c): Promise<Saved> {
      const { id, isNew, existing } = await upsertSnmpDevice(ip, hit.cred, hit.sys, viaFor(c, 'snmp-scan'));
      // SNMP state changed: newly SNMP-managed, or SNMP was silent before and answers now
      const changed = existing != null && (!existing.snmp_enabled || existing.snmp_reachable === false);
      await afterSave(ip, id);
      return { id, isNew, changed };
    },

    async saveReachable(ip, r, c): Promise<Saved> {
      const now = new Date();
      const seen = { status: 'up', latency_ms: r.rttMs, reach_method: r.method, last_seen_at: now, last_polled_at: now };
      const { id, isNew, existing } = await upsertDeviceByIp(
        ip,
        { ...seen, snmp_enabled: false, discovered_via: viaFor(c, 'ping') },
        (d) => ({
          ...seen,
          // An SNMP-managed device that only answers ping: online, but SNMP is silent
          snmp_reachable: d.snmp_enabled ? false : undefined,
        }),
      );
      // SNMP state changed: an SNMP-managed device whose SNMP just went silent
      const changed = existing != null && existing.snmp_enabled && existing.snmp_reachable !== false;
      await afterSave(ip, id);
      return { id, isNew, changed };
    },

    async saveArpOnly(ip, mac): Promise<Saved> {
      const now = new Date();
      const { id, isNew } = await upsertDeviceByIp(
        ip,
        { mac_address: mac, snmp_enabled: false, status: 'unknown', discovered_via: 'arp', last_seen_at: now },
        () => ({ mac_address: mac ?? undefined, last_seen_at: now }),
      );
      await afterSave(ip, id);
      return { id, isNew, changed: false };
    },

    async updateMac(ip, mac) {
      await prisma.device.updateMany({ where: { ip, mac_address: null }, data: { mac_address: mac } });
    },

    async onResult(r) {
      if (ctx.trigger !== 'manual' && !r.isNew && !r.changed) return;
      await prisma.discoveryResult.create({
        data: {
          job_id: ctx.jobId,
          ip: r.ip,
          device_id: r.deviceId,
          responded: r.responded,
          is_new: r.isNew,
          source: r.source,
          sys_name: r.sys?.sysName,
          sys_descr: r.sys?.sysDescr?.slice(0, 500),
        },
      });
    },

    onProgress() {},
    shouldStop: () => false,
  };
}
