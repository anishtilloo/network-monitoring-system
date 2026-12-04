import { describe, expect, it, vi } from 'vitest';

// deps.ts pulls in Prisma/config at import time; the hostname rule itself is pure.
const prismaMock = vi.hoisted(() => ({}) as Record<string, any>);
vi.mock('../../db/prisma.js', () => ({ prisma: prismaMock, isUniqueViolation: () => false }));

const { buildDeps, snmpHostname } = await import('./deps.js');

describe('snmpHostname', () => {
  it('uses sysName when the device has no hostname yet (new device)', () => {
    expect(snmpHostname({ hostname: null, dns_name: null, snmp_enabled: false }, 'core-rtr-01')).toBe('core-rtr-01');
  });

  it('replaces a DNS-derived hostname with sysName when the device becomes SNMP-managed', () => {
    expect(snmpHostname({ hostname: 'host.lan', dns_name: 'host.lan', snmp_enabled: false }, 'core-rtr-01')).toBe('core-rtr-01');
  });

  it('keeps a DNS-derived hostname when the device has no sysName', () => {
    expect(snmpHostname({ hostname: 'host.lan', dns_name: 'host.lan', snmp_enabled: false }, null)).toBe('host.lan');
  });

  it('keeps a user-entered hostname that differs from the DNS name', () => {
    expect(snmpHostname({ hostname: 'my-router', dns_name: 'host.lan', snmp_enabled: false }, 'core-rtr-01')).toBe('my-router');
  });

  it('keeps the hostname of an already SNMP-managed device', () => {
    expect(snmpHostname({ hostname: 'host.lan', dns_name: 'host.lan', snmp_enabled: true }, 'core-rtr-01')).toBe('host.lan');
  });
});

describe('saveSnmp', () => {
  const cred = { id: 7, version: '2c', port: 161, community: 'public' } as any;
  const sys = { sysName: 'r1', sysDescr: 'Linux', sysObjectID: '1.3.6.1.4.1.8072.3.2.10', sysContact: null, sysLocation: null, uptimeSeconds: 5 } as any;
  const deps = () => buildDeps({ jobId: 'j', trigger: 'passive', creds: [cred], resolveDns: false, dnsServers: [], typed: new Set() });

  it('marks a newly created SNMP device as SNMP-reachable', async () => {
    const create = vi.fn(async (_args: any) => ({ id: 'd1' }));
    prismaMock.device = { findUnique: vi.fn(async () => null), create };
    const saved = await deps().saveSnmp('10.0.0.1', { cred, sys }, { ip: '10.0.0.1', hop: 0, source: 'seed' });
    expect(saved).toEqual({ id: 'd1', isNew: true, changed: false });
    expect(create.mock.calls[0][0].data).toMatchObject({ snmp_enabled: true, snmp_reachable: true, reach_method: 'snmp' });
  });

  it('marks an updated device SNMP-reachable, so the next run does not report it as changed again', async () => {
    const existing = { id: 'd1', hostname: null, dns_name: null, snmp_enabled: false, snmp_reachable: null, device_type: 'unknown', location_id: null };
    const update = vi.fn(async (_args: any) => ({ id: 'd1' }));
    prismaMock.device = { findUnique: vi.fn(async () => existing), update };
    const saved = await deps().saveSnmp('10.0.0.1', { cred, sys }, { ip: '10.0.0.1', hop: 0, source: 'arp' });
    expect(saved).toEqual({ id: 'd1', isNew: false, changed: true });
    expect(update.mock.calls[0][0].data).toMatchObject({ snmp_enabled: true, snmp_reachable: true, reach_method: 'snmp' });
  });
});
