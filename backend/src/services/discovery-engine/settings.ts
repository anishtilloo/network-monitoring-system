import net from 'node:net';
import { z } from 'zod';
import { config } from '../../config.js';
import { prisma } from '../../db/prisma.js';
import type { DiscoverySettings } from '../../generated/prisma/client.js';
import { expandTargets, inSpans, parseSpan, type IpSpan } from '../../utils/cidr.js';
import { loadCredentials } from '../credentials.js';
import type { SnmpCredential } from '../snmp/client.js';

export const MIN_PASSIVE_INTERVAL_MIN = 5;
export const MIN_ACTIVE_INTERVAL_MIN = 30;
export const MAX_HOPS_LIMIT = 5;

/** Shape/type checks only; semantic rules live in validateSettings. Omitted fields take defaults (PUT is a full replace). */
export const settingsSchema = z.object({
  passiveEnabled: z.boolean().default(false),
  passiveIntervalMin: z.number().int().default(15),
  activeEnabled: z.boolean().default(false),
  activeIntervalMin: z.number().int().default(120),
  allowedSubnets: z.array(z.string().trim().min(1)).default([]),
  scanRanges: z.array(z.string().trim().min(1)).default([]),
  seedIps: z.array(z.string().trim().min(1)).default([]),
  excludedRanges: z.array(z.string().trim().min(1)).default([]),
  credentialIds: z.array(z.number().int()).default([]),
  maxHops: z.number().int().default(3),
  resolveDns: z.boolean().default(true),
  dnsServers: z.array(z.string().trim().min(1)).default([]),
});
export type SettingsInput = z.infer<typeof settingsSchema>;

/** Pure cross-field validation. Returns error messages; empty means valid. */
export function validateSettings(input: SettingsInput, readableCredentialCount: number): string[] {
  const errors: string[] = [];

  const checkSpans = (label: string, list: string[]) => {
    for (const t of list) {
      try {
        parseSpan(t);
      } catch {
        errors.push(`${label}: "${t}" is not a valid IP, range or CIDR`);
      }
    }
  };
  // Allowed subnets and exclusions are filters: parsed, never expanded.
  checkSpans('Allowed subnets', input.allowedSubnets);
  checkSpans('Excluded ranges', input.excludedRanges);

  try {
    expandTargets(input.scanRanges, config.DISCOVERY_MAX_HOSTS);
  } catch (e) {
    errors.push(`Scan ranges: ${(e as Error).message}`);
  }

  for (const ip of input.seedIps) if (!net.isIPv4(ip)) errors.push(`Seed IPs: "${ip}" is not an IPv4 address`);
  for (const ip of input.dnsServers) if (!net.isIPv4(ip)) errors.push(`DNS servers: "${ip}" is not an IPv4 address`);

  if (input.passiveIntervalMin < MIN_PASSIVE_INTERVAL_MIN)
    errors.push(`Passive interval must be at least ${MIN_PASSIVE_INTERVAL_MIN} minutes`);
  if (input.activeIntervalMin < MIN_ACTIVE_INTERVAL_MIN)
    errors.push(`Active interval must be at least ${MIN_ACTIVE_INTERVAL_MIN} minutes`);
  if (input.maxHops < 0 || input.maxHops > MAX_HOPS_LIMIT) errors.push(`Max hops must be between 0 and ${MAX_HOPS_LIMIT}`);

  if (input.passiveEnabled || input.activeEnabled) {
    if (input.allowedSubnets.length < 1) errors.push('Add at least one allowed subnet before enabling discovery');
    if (readableCredentialCount < 1) errors.push('Add at least one readable SNMP credential profile before enabling discovery');
  }
  return errors;
}

/**
 * Pure, non-blocking warnings for settings that save fine but make a sweep do nothing:
 * scan ranges outside the allowed subnets (active drops them) and passive with Max hops 0 (no tables read).
 */
export function settingsWarnings(
  input: Pick<SettingsInput, 'passiveEnabled' | 'maxHops' | 'allowedSubnets' | 'scanRanges'>,
): string[] {
  const warnings: string[] = [];
  const allowed: IpSpan[] = [];
  for (const a of input.allowedSubnets) {
    try {
      allowed.push(parseSpan(a));
    } catch {
      /* invalid entries are reported by validateSettings */
    }
  }
  for (const range of input.scanRanges) {
    let ips: string[];
    try {
      ips = expandTargets([range], config.DISCOVERY_MAX_HOSTS);
    } catch {
      continue;
    }
    const outside = ips.filter((ip) => !inSpans(ip, allowed)).length;
    if (!ips.length || !outside) continue;
    warnings.push(
      outside === ips.length
        ? `Scan range ${range} lies outside the allowed subnets, so the active sweep skips it.`
        : `Part of scan range ${range} (${outside} of ${ips.length} addresses) lies outside the allowed subnets and is skipped.`,
    );
  }
  if (input.passiveEnabled && input.maxHops === 0)
    warnings.push('Passive discovery with Max hops 0 reads no neighbour tables, so it finds nothing new beyond the seed IPs.');
  return warnings;
}

/** Credential profiles to use: the listed ids in order, or all profiles by id when empty. */
export async function resolveCredentials(ids: number[]): Promise<{ creds: SnmpCredential[]; unreadable: string[] }> {
  if (ids.length) return loadCredentials(ids);
  const all = await prisma.snmpCredential.findMany({ orderBy: { id: 'asc' }, select: { id: true } });
  return loadCredentials(all.map((c) => c.id));
}

/** Settings row (singleton id 1), created with defaults if missing. */
export async function getSettings(): Promise<DiscoverySettings> {
  return prisma.discoverySettings.upsert({ where: { id: 1 }, create: { id: 1 }, update: {} });
}

export async function saveSettings(input: SettingsInput, userId: string | null): Promise<DiscoverySettings> {
  const data = {
    passive_enabled: input.passiveEnabled,
    passive_interval_min: input.passiveIntervalMin,
    active_enabled: input.activeEnabled,
    active_interval_min: input.activeIntervalMin,
    allowed_subnets: input.allowedSubnets,
    scan_ranges: input.scanRanges,
    seed_ips: input.seedIps,
    excluded_ranges: input.excludedRanges,
    credential_ids: input.credentialIds,
    max_hops: input.maxHops,
    resolve_dns: input.resolveDns,
    dns_servers: input.dnsServers,
    updated_at: new Date(),
    updated_by: userId,
  };
  return prisma.discoverySettings.upsert({ where: { id: 1 }, create: { id: 1, ...data }, update: data });
}

export function toApi(s: DiscoverySettings) {
  return {
    passiveEnabled: s.passive_enabled,
    passiveIntervalMin: s.passive_interval_min,
    activeEnabled: s.active_enabled,
    activeIntervalMin: s.active_interval_min,
    allowedSubnets: s.allowed_subnets,
    scanRanges: s.scan_ranges,
    seedIps: s.seed_ips,
    excludedRanges: s.excluded_ranges,
    credentialIds: s.credential_ids,
    maxHops: s.max_hops,
    resolveDns: s.resolve_dns,
    dnsServers: s.dns_servers,
    lastPassiveAt: s.last_passive_at,
    lastActiveAt: s.last_active_at,
    updatedAt: s.updated_at,
  };
}
