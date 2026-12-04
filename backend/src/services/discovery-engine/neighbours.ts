import type snmp from 'net-snmp';
import { toMac } from '../snmp/client.js';
import { OID } from '../snmp/oids.js';
import { isReservedAddress } from '../../utils/cidr.js';

export type NeighbourTable = 'route' | 'arp';
export type Neighbours = {
  arp: Map<string, string | null>;
  nextHops: Set<string>;
  /** The device's own interface addresses (ipAdEntAddr); never candidates of their own. */
  ownAddrs: Set<string>;
  /** Tables that hit their row cap, so some neighbours were not read. */
  truncated: NeighbourTable[];
};
type Rows = Map<string, snmp.VarbindValue>;

const octets = (parts: string[]): string | null => {
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  return nums.every((n) => n >= 0 && n <= 255) ? nums.join('.') : null;
};

const ipv4FromValue = (v: snmp.VarbindValue | null | undefined): string | null => {
  if (Buffer.isBuffer(v)) return v.length === 4 ? octets([...v].map(String)) : null;
  if (typeof v === 'string') return octets(v.trim().split('.'));
  return null;
};

const setArp = (out: Map<string, string | null>, ip: string, mac: string | null) => {
  if (mac || !out.has(ip)) out.set(ip, mac ?? out.get(ip) ?? null);
};

export function parseLegacyArp(rows: Rows): Map<string, string | null> {
  const out = new Map<string, string | null>();
  for (const [suffix, value] of rows) {
    const parts = suffix.split('.');
    if (parts.length !== 5) continue; // ifIndex.a.b.c.d
    const ip = octets(parts.slice(1));
    if (ip) setArp(out, ip, toMac(value));
  }
  return out;
}

export function parsePhysicalArp(rows: Rows): Map<string, string | null> {
  const out = new Map<string, string | null>();
  for (const [suffix, value] of rows) {
    const parts = suffix.split('.');
    if (parts.length !== 7 || parts[1] !== '1' || parts[2] !== '4') continue; // ifIndex.1.4.a.b.c.d
    const ip = octets(parts.slice(3));
    if (ip) setArp(out, ip, toMac(value));
  }
  return out;
}

const collectHops = (rows: Rows): Set<string> => {
  const out = new Set<string>();
  for (const value of rows.values()) {
    const ip = ipv4FromValue(value);
    if (ip && ip !== '0.0.0.0') out.add(ip);
  }
  return out;
};

export const parseLegacyRoutes = (rows: Rows): Set<string> => collectHops(rows);
export const parseCidrRoutes = (rows: Rows): Set<string> => collectHops(rows);

/** ipAdEntAddr rows: the index suffix is the address; the value (IpAddress) is the fallback. */
export function parseOwnAddrs(rows: Rows): Set<string> {
  const out = new Set<string>();
  for (const [suffix, value] of rows) {
    const ip = octets(suffix.split('.')) ?? ipv4FromValue(value);
    if (ip && ip !== '0.0.0.0') out.add(ip);
  }
  return out;
}

/** Row caps: a full BGP table (~1M routes) must not be walked into memory on every run. */
export const ROUTE_TABLE_MAX_ROWS = 10_000;
export const ARP_TABLE_MAX_ROWS = 20_000;
const OWN_ADDR_MAX_ROWS = 4_096;

type Walker = { subtree(oid: string, maxRepetitions?: number, maxRows?: number): Promise<Map<string, snmp.VarbindValue>> };

const walk = async (session: Walker, oid: string, maxRows: number): Promise<{ rows: Rows; truncated: boolean }> => {
  try {
    const rows = (await session.subtree(oid, 40, maxRows)) ?? new Map();
    return { rows, truncated: rows.size >= maxRows };
  } catch {
    return { rows: new Map(), truncated: false };
  }
};

const usable = (ip: string, own: Set<string>) => !own.has(ip) && !isReservedAddress(ip);

export async function readNeighbours(session: Walker, ownIp: string): Promise<Neighbours> {
  const [addrs, legacy, physical, legacyRoutes, cidrRoutes] = await Promise.all([
    walk(session, OID.ipAdEntAddr, OWN_ADDR_MAX_ROWS),
    walk(session, OID.ipNetToMediaPhysAddress, ARP_TABLE_MAX_ROWS),
    walk(session, OID.ipNetToPhysicalPhysAddress, ARP_TABLE_MAX_ROWS),
    walk(session, OID.ipRouteNextHop, ROUTE_TABLE_MAX_ROWS),
    walk(session, OID.inetCidrRouteNextHop, ROUTE_TABLE_MAX_ROWS),
  ]);
  const ownAddrs = parseOwnAddrs(addrs.rows);
  ownAddrs.add(ownIp);
  const arp = new Map<string, string | null>();
  for (const table of [parseLegacyArp(legacy.rows), parsePhysicalArp(physical.rows)]) {
    // .255 is dropped for ARP entries only (a broadcast host); a .255 next-hop is a valid address in wider subnets
    for (const [ip, mac] of table) if (usable(ip, ownAddrs) && !ip.endsWith('.255')) setArp(arp, ip, mac);
  }
  const nextHops = new Set<string>();
  for (const ip of [...parseLegacyRoutes(legacyRoutes.rows), ...parseCidrRoutes(cidrRoutes.rows)]) {
    if (usable(ip, ownAddrs)) nextHops.add(ip);
  }
  const truncated: NeighbourTable[] = [];
  if (legacyRoutes.truncated || cidrRoutes.truncated) truncated.push('route');
  if (legacy.truncated || physical.truncated) truncated.push('arp');
  return { arp, nextHops, ownAddrs, truncated };
}
