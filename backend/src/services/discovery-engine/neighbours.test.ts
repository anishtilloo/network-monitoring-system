import { describe, expect, it } from 'vitest';
import type snmp from 'net-snmp';
import { OID } from '../snmp/oids.js';
import {
  ARP_TABLE_MAX_ROWS, parseCidrRoutes, parseLegacyArp, parseLegacyRoutes, parseOwnAddrs, parsePhysicalArp, readNeighbours, ROUTE_TABLE_MAX_ROWS,
} from './neighbours.js';

type Rows = Map<string, snmp.VarbindValue>;
const mac = (last: number) => Buffer.from([0, 0x1b, 0x2c, 0, 0, last]);

describe('parseLegacyArp', () => {
  it('parses ifIndex.a.b.c.d rows', () => {
    expect(parseLegacyArp(new Map([['3.10.0.0.5', mac(1)]]) as Rows)).toEqual(new Map([['10.0.0.5', '00:1b:2c:00:00:01']]));
  });
  it('keeps null for invalid MAC and skips malformed suffixes', () => {
    const r = parseLegacyArp(new Map<string, snmp.VarbindValue>([['3.10.0.0.7', Buffer.alloc(0)], ['bad', mac(2)], ['3.300.0.0.1', mac(3)]]));
    expect(r).toEqual(new Map([['10.0.0.7', null]]));
  });
});

describe('parsePhysicalArp', () => {
  it('keeps IPv4 and skips IPv6', () => {
    const rows = new Map<string, snmp.VarbindValue>([
      ['3.1.4.10.0.0.6', mac(2)],
      ['3.2.16.254.128.0.0.0.0.0.0.0.0.0.0.0.0.0.1', mac(3)],
      ['3.1.16.1.2.3.4.5.6.7.8.9.10.11.12.13.14.15.16', mac(4)],
    ]);
    expect(parsePhysicalArp(rows)).toEqual(new Map([['10.0.0.6', '00:1b:2c:00:00:02']]));
  });
});

describe('parseLegacyRoutes', () => {
  it('collects next hops, skipping 0.0.0.0', () => {
    const rows = new Map<string, snmp.VarbindValue>([['10.1.0.0', '10.0.0.1'], ['0.0.0.0', '0.0.0.0'], ['10.2.0.0', Buffer.from([10, 0, 0, 3])], ['10.3.0.0', 'garbage']]);
    expect(parseLegacyRoutes(rows)).toEqual(new Set(['10.0.0.1', '10.0.0.3']));
  });
});

describe('parseCidrRoutes', () => {
  it('accepts 4-byte buffers and skips empty or 16-byte ones', () => {
    const rows = new Map<string, snmp.VarbindValue>([['a', Buffer.from([10, 0, 0, 2])], ['b', Buffer.alloc(0)], ['c', Buffer.alloc(16, 1)], ['d', '10.0.0.4'], ['e', Buffer.from([0, 0, 0, 0])]]);
    expect(parseCidrRoutes(rows)).toEqual(new Set(['10.0.0.2', '10.0.0.4']));
  });
});

describe('readNeighbours', () => {
  it('merges tables, prefers MACs, drops own/.255 ARP/reserved, tolerates a rejecting table', async () => {
    const tables: Record<string, Rows | 'reject'> = {
      [OID.ipNetToMediaPhysAddress]: new Map<string, snmp.VarbindValue>([
        ['1.10.0.0.5', Buffer.alloc(0)], ['1.10.0.0.9', mac(9)], ['1.10.0.0.255', mac(8)], ['1.169.254.1.1', mac(7)],
      ]),
      [OID.ipNetToPhysicalPhysAddress]: new Map<string, snmp.VarbindValue>([['1.1.4.10.0.0.5', mac(5)], ['1.1.4.10.0.0.1', mac(1)]]),
      [OID.ipRouteNextHop]: 'reject',
      [OID.inetCidrRouteNextHop]: new Map<string, snmp.VarbindValue>([['x', Buffer.from([10, 0, 0, 254])], ['y', Buffer.from([10, 0, 0, 1])], ['z', Buffer.from([127, 0, 0, 1])], ['w', Buffer.from([10, 0, 1, 255])]]),
    };
    const session = {
      subtree: async (oid: string) => {
        const t = tables[oid];
        if (t === 'reject') throw new Error('boom');
        return t ?? new Map();
      },
    };
    const n = await readNeighbours(session, '10.0.0.1');
    expect(n.arp).toEqual(new Map([['10.0.0.5', '00:1b:2c:00:00:05'], ['10.0.0.9', '00:1b:2c:00:00:09']]));
    // A .255 next-hop is kept (valid host address in a wider subnet); .255 is dropped for ARP only
    expect(n.nextHops).toEqual(new Set(['10.0.0.254', '10.0.1.255']));
    expect(n.truncated).toEqual([]);
  });

  it("excludes the device's own interface addresses (ipAdEntAddr) from ARP and next-hops", async () => {
    const tables: Record<string, Rows> = {
      [OID.ipAdEntAddr]: new Map<string, snmp.VarbindValue>([['10.0.0.1', '10.0.0.1'], ['10.0.1.1', Buffer.from([10, 0, 1, 1])]]),
      [OID.ipNetToMediaPhysAddress]: new Map<string, snmp.VarbindValue>([['2.10.0.1.1', mac(1)], ['2.10.0.1.20', mac(0x20)]]),
      [OID.ipRouteNextHop]: new Map<string, snmp.VarbindValue>([['10.9.0.0', '10.0.1.1'], ['10.8.0.0', '10.0.1.254']]),
    };
    const session = { subtree: async (oid: string) => tables[oid] ?? new Map() };
    const n = await readNeighbours(session, '10.0.0.1');
    expect(n.ownAddrs).toEqual(new Set(['10.0.0.1', '10.0.1.1']));
    expect(n.arp).toEqual(new Map([['10.0.1.20', '00:1b:2c:00:00:20']]));
    expect(n.nextHops).toEqual(new Set(['10.0.1.254']));
  });

  it('caps route and ARP walks and reports the truncated tables', async () => {
    const asked: Record<string, number | undefined> = {};
    const big = (n: number, row: (i: number) => [string, snmp.VarbindValue]) => new Map<string, snmp.VarbindValue>(Array.from({ length: n }, (_, i) => row(i)));
    const ip = (i: number) => `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${(i & 255) || 1}`;
    const tables: Record<string, Rows> = {
      [OID.ipRouteNextHop]: big(ROUTE_TABLE_MAX_ROWS + 500, (i) => [`r${i}`, ip(i)]),
      [OID.ipNetToMediaPhysAddress]: big(100, (i) => [`1.10.200.0.${i + 1}`, mac(1)]),
    };
    // Fake session honouring maxRows like SnmpSession.subtree does
    const session = {
      subtree: async (oid: string, _rep?: number, maxRows = Infinity) => {
        asked[oid] = maxRows;
        return new Map([...(tables[oid] ?? new Map())].slice(0, maxRows));
      },
    };
    const n = await readNeighbours(session, '10.0.0.1');
    expect(asked[OID.ipRouteNextHop]).toBe(ROUTE_TABLE_MAX_ROWS);
    expect(asked[OID.inetCidrRouteNextHop]).toBe(ROUTE_TABLE_MAX_ROWS);
    expect(asked[OID.ipNetToMediaPhysAddress]).toBe(ARP_TABLE_MAX_ROWS);
    expect(asked[OID.ipNetToPhysicalPhysAddress]).toBe(ARP_TABLE_MAX_ROWS);
    expect(n.truncated).toEqual(['route']);
    expect(n.nextHops.size).toBeLessThanOrEqual(ROUTE_TABLE_MAX_ROWS);
    expect(n.arp.size).toBe(100);
  });
});

describe('parseOwnAddrs', () => {
  it('reads the address from the index suffix, falling back to the value', () => {
    const rows = new Map<string, snmp.VarbindValue>([['10.0.0.1', '10.0.0.1'], ['bad', Buffer.from([10, 0, 2, 1])], ['x', 'garbage'], ['0.0.0.0', '0.0.0.0']]);
    expect(parseOwnAddrs(rows)).toEqual(new Set(['10.0.0.1', '10.0.2.1']));
  });
});
