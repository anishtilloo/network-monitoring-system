import { describe, expect, it } from 'vitest';
import type { SnmpCredential } from '../snmp/client.js';
import type { SystemInfo } from '../poller.js';
import { parseSpans } from '../../utils/cidr.js';
import { runPipeline, type KnownDevice, type PipelineDeps, type PipelineOptions } from './pipeline.js';
import type { Candidate } from './filter.js';

const cred: SnmpCredential = { id: 1, name: 'public', version: '2c', port: 161, secret: { community: 'public' } } as SnmpCredential;
const sys: SystemInfo = { sysDescr: 'x', sysObjectID: null, sysName: 'r', sysContact: null, sysLocation: null, sysServices: null, uptimeSeconds: null };

/** A simulated network host: answers SNMP and/or ping, and has neighbour tables. */
type Host = { snmp?: boolean; up?: boolean; arp?: Record<string, string | null>; routes?: string[]; own?: string[]; truncated?: ('route' | 'arp')[] };

function fakeDeps(net: Record<string, Host>, known: Record<string, KnownDevice> = {}, over: Partial<PipelineDeps> = {}) {
  const calls = {
    probed: [] as string[], reached: [] as string[], read: [] as string[],
    saveSnmp: [] as string[], saveReachable: [] as string[], saveArpOnly: [] as { ip: string; mac: string | null }[],
    macs: [] as { ip: string; mac: string }[], results: [] as { ip: string; source: string }[], progress: 0,
  };
  let nextId = 1;
  const save = async (ip: string) => ({ id: known[ip]?.id ?? `d${nextId++}`, isNew: !known[ip], changed: true });
  const deps: PipelineDeps = {
    known: async (ip) => known[ip] ?? null,
    isIgnored: async () => false,
    probeSnmp: async (ip) => { calls.probed.push(ip); return net[ip]?.snmp ? { cred, sys } : null; },
    reach: async (ip) => { calls.reached.push(ip); const up = !!net[ip]?.up; return { up, method: up ? 'icmp' : null, rttMs: up ? 1 : null }; },
    readNeighbours: async (ip) => {
      calls.read.push(ip);
      const h = net[ip] ?? {};
      return { arp: new Map(Object.entries(h.arp ?? {})), nextHops: new Set(h.routes ?? []), ownAddrs: new Set([ip, ...(h.own ?? [])]), truncated: h.truncated ?? [] };
    },
    saveSnmp: async (ip) => { calls.saveSnmp.push(ip); return save(ip); },
    saveReachable: async (ip) => { calls.saveReachable.push(ip); return save(ip); },
    saveArpOnly: async (ip, mac) => { calls.saveArpOnly.push({ ip, mac }); return save(ip); },
    updateMac: async (ip, mac) => { calls.macs.push({ ip, mac }); },
    onResult: async (r) => { calls.results.push({ ip: r.ip, source: r.source }); },
    onProgress: () => { calls.progress++; },
    shouldStop: () => false,
    ...over,
  };
  return { deps, calls };
}

const seed = (ip: string): Candidate => ({ ip, hop: 0, source: 'seed' });
const opts = (o: Partial<PipelineOptions> & { allowed?: string[] } = {}): PipelineOptions => ({
  mode: o.mode ?? 'manual',
  start: o.start ?? [],
  knownSources: o.knownSources,
  maxHops: o.maxHops ?? 3,
  maxCandidates: o.maxCandidates ?? 4096,
  concurrency: o.concurrency ?? 4,
  pingSweep: o.pingSweep ?? true,
  readTables: o.readTables ?? true,
  filter: o.filter ?? { allowed: parseSpans(o.allowed ?? []), excluded: [], ignored: new Set(), typed: new Set() },
});

describe('runPipeline', () => {
  it('hop limit: neighbours are read only below maxHops', async () => {
    const { deps, calls } = fakeDeps({
      '10.0.0.1': { snmp: true, routes: ['10.0.0.2'] },
      '10.0.0.2': { snmp: true, routes: ['10.0.0.3'] },
      '10.0.0.3': { snmp: true, routes: ['10.0.0.4'] },
      '10.0.0.4': { snmp: true },
    });
    const r = await runPipeline(opts({ start: [seed('10.0.0.1')], maxHops: 2 }), deps);
    expect(calls.probed.sort()).toEqual(['10.0.0.1', '10.0.0.2', '10.0.0.3']);
    expect(calls.read.sort()).toEqual(['10.0.0.1', '10.0.0.2']);
    expect(r.snmpResponders.map((s) => s.ip).sort()).toEqual(['10.0.0.1', '10.0.0.2', '10.0.0.3']);
    expect(r).toMatchObject({ scanned: 3, found: 3, created: 3, capped: false });
  });

  it('loop: routers listing each other are probed and read once each', async () => {
    const { deps, calls } = fakeDeps({
      '10.0.0.1': { snmp: true, routes: ['10.0.0.2'], arp: { '10.0.0.2': 'aa:aa:aa:aa:aa:02' } },
      '10.0.0.2': { snmp: true, routes: ['10.0.0.1'], arp: { '10.0.0.1': 'aa:aa:aa:aa:aa:01' } },
    });
    await runPipeline(opts({ start: [seed('10.0.0.1')], maxHops: 5 }), deps);
    expect(calls.probed.sort()).toEqual(['10.0.0.1', '10.0.0.2']);
    expect(calls.read.sort()).toEqual(['10.0.0.1', '10.0.0.2']);
    expect(calls.saveSnmp.sort()).toEqual(['10.0.0.1', '10.0.0.2']);
  });

  it('read-only (1a): out-of-subnet next-hop is read but not saved', async () => {
    const { deps, calls } = fakeDeps({
      '10.0.0.1': { snmp: true, routes: ['172.31.0.1'] },
      '172.31.0.1': { snmp: true, arp: { '10.0.0.50': 'aa:bb:cc:dd:ee:50', '172.31.0.9': 'aa:bb:cc:dd:ee:09' } },
      '10.0.0.50': { up: true },
      '172.31.0.9': { up: true },
    });
    const r = await runPipeline(opts({ mode: 'background-active', allowed: ['10.0.0.0/24'], start: [seed('10.0.0.1')] }), deps);
    expect(r.readOnlyRouters).toEqual(['172.31.0.1']);
    expect(calls.saveSnmp).toEqual(['10.0.0.1']);
    expect(calls.saveReachable).toEqual(['10.0.0.50']);
    expect(calls.reached).not.toContain('172.31.0.1');
    expect(calls.probed).not.toContain('172.31.0.9');
    expect(calls.reached).not.toContain('172.31.0.9');
    expect(r.unmanagedIds).toHaveLength(1);
  });

  it('read-only next-hop that does not answer SNMP is dropped without ping', async () => {
    const { deps, calls } = fakeDeps({ '10.0.0.1': { snmp: true, routes: ['172.31.0.1'] }, '172.31.0.1': { up: true } });
    const r = await runPipeline(opts({ mode: 'background-active', allowed: ['10.0.0.0/24'], start: [seed('10.0.0.1')] }), deps);
    expect(r.readOnlyRouters).toEqual([]);
    expect(calls.reached).toEqual([]);
    expect(calls.read).toEqual(['10.0.0.1']);
  });

  it('ignored mid-run: an IP ignored after the run starts is never inserted', async () => {
    let ignoredNow = false;
    const { deps, calls } = fakeDeps(
      { '10.0.0.1': { snmp: true, arp: { '10.0.0.50': 'aa:bb:cc:dd:ee:50' } }, '10.0.0.50': { up: true } },
      {},
      {
        isIgnored: async (ip) => ignoredNow && ip === '10.0.0.50',
        readNeighbours: async () => { ignoredNow = true; return { arp: new Map([['10.0.0.50', 'aa:bb:cc:dd:ee:50']]), nextHops: new Set(), ownAddrs: new Set(), truncated: [] }; },
      },
    );
    await runPipeline(opts({ mode: 'background-active', allowed: ['10.0.0.0/24'], start: [seed('10.0.0.1')] }), deps);
    expect(calls.saveReachable).toEqual([]);
    expect(calls.saveArpOnly).toEqual([]);
    expect(calls.saveSnmp).toEqual(['10.0.0.1']);
  });

  it('typed IPs skip the ignored re-check in manual mode', async () => {
    const { deps, calls } = fakeDeps({ '10.0.0.5': { up: true } }, {}, { isIgnored: async () => true });
    const filter = { allowed: [], excluded: [], ignored: new Set<string>(), typed: new Set(['10.0.0.5']) };
    await runPipeline(opts({ start: [{ ip: '10.0.0.5', hop: 0, source: 'range' }], filter }), deps);
    expect(calls.saveReachable).toEqual(['10.0.0.5']);
  });

  it('cap: stops adding candidates at maxCandidates', async () => {
    const arp: Record<string, string | null> = {};
    for (let i = 10; i < 20; i++) arp[`10.0.0.${i}`] = null;
    const { deps, calls } = fakeDeps({ '10.0.0.1': { snmp: true, arp } });
    const r = await runPipeline(opts({ start: [seed('10.0.0.1')], maxCandidates: 5 }), deps);
    expect(r.capped).toBe(true);
    expect(r.scanned).toBe(5);
    expect(calls.probed).toHaveLength(5);
  });

  it('passive: known SNMP source is read without probing; known non-SNMP neighbour is skipped', async () => {
    const known: Record<string, KnownDevice> = {
      '10.0.0.1': { id: 'k1', snmp: true, credential: cred },
      '10.0.0.7': { id: 'k7', snmp: false, credential: null },
    };
    const { deps, calls } = fakeDeps({ '10.0.0.1': { snmp: true, arp: { '10.0.0.7': 'aa:bb:cc:dd:ee:07' } }, '10.0.0.7': { snmp: true } }, known);
    const r = await runPipeline(opts({ mode: 'background-passive', allowed: ['10.0.0.0/24'], knownSources: [{ ip: '10.0.0.1', cred }] }), deps);
    expect(calls.read).toEqual(['10.0.0.1']);
    expect(calls.probed).toEqual([]);
    expect(calls.saveSnmp).toEqual([]);
    expect(calls.macs).toEqual([{ ip: '10.0.0.7', mac: 'aa:bb:cc:dd:ee:07' }]);
    expect(r.created).toBe(0);
  });

  it('active: known non-SNMP neighbour gets an SNMP-only retry and is upgraded on a hit', async () => {
    const known: Record<string, KnownDevice> = {
      '10.0.0.1': { id: 'k1', snmp: true, credential: cred },
      '10.0.0.7': { id: 'k7', snmp: false, credential: null },
      '10.0.0.8': { id: 'k8', snmp: false, credential: null },
    };
    const { deps, calls } = fakeDeps(
      { '10.0.0.1': { snmp: true, routes: ['10.0.0.7', '10.0.0.8'] }, '10.0.0.7': { snmp: true }, '10.0.0.8': { up: true } },
      known,
    );
    const r = await runPipeline(opts({ mode: 'background-active', allowed: ['10.0.0.0/24'], start: [{ ip: '10.0.0.1', hop: 0, source: 'range' }] }), deps);
    expect(calls.probed.sort()).toEqual(['10.0.0.7', '10.0.0.8']); // known SNMP 10.0.0.1 not probed
    expect(calls.read).toContain('10.0.0.1');
    expect(calls.saveSnmp).toEqual(['10.0.0.7']);
    expect(calls.reached).toEqual([]); // no ping/TCP for known non-SNMP devices
    expect(calls.saveReachable).toEqual([]);
    expect(r.snmpResponders).toEqual([{ id: 'k7', ip: '10.0.0.7', cred }]);
    expect(r.created).toBe(0);
  });

  it('manual: known SNMP device is probed normally', async () => {
    const known: Record<string, KnownDevice> = { '10.0.0.1': { id: 'k1', snmp: true, credential: cred } };
    const { deps, calls } = fakeDeps({ '10.0.0.1': { snmp: true } }, known);
    await runPipeline(opts({ start: [seed('10.0.0.1')] }), deps);
    expect(calls.probed).toEqual(['10.0.0.1']);
    expect(calls.saveSnmp).toEqual(['10.0.0.1']);
  });

  it('ARP-only: a silent ARP candidate is saved with its MAC', async () => {
    const { deps, calls } = fakeDeps({ '10.0.0.1': { snmp: true, arp: { '10.0.0.60': 'aa:bb:cc:dd:ee:60' } } });
    const r = await runPipeline(opts({ start: [seed('10.0.0.1')] }), deps);
    expect(calls.reached).toContain('10.0.0.60');
    expect(calls.saveArpOnly).toEqual([{ ip: '10.0.0.60', mac: 'aa:bb:cc:dd:ee:60' }]);
    expect(calls.results).toContainEqual({ ip: '10.0.0.60', source: 'arp' });
    expect(r.unmanagedIds).toHaveLength(1);
    expect(r).toMatchObject({ found: 2, created: 2 });
  });

  it('per-candidate probe errors are logged and do not stop the run', async () => {
    const { deps, calls } = fakeDeps({ '10.0.0.2': { up: true } }, {}, {
      probeSnmp: async (ip) => { calls.probed.push(ip); if (ip === '10.0.0.1') throw new Error('boom'); return null; },
    });
    const r = await runPipeline(opts({ start: [seed('10.0.0.1'), seed('10.0.0.2')] }), deps);
    expect(calls.saveReachable).toEqual(['10.0.0.2']);
    expect(r.scanned).toBe(2);
  });

  it('save errors propagate', async () => {
    const { deps } = fakeDeps({ '10.0.0.1': { snmp: true } }, {}, { saveSnmp: async () => { throw new Error('db down'); } });
    await expect(runPipeline(opts({ start: [seed('10.0.0.1')] }), deps)).rejects.toThrow('db down');
  });

  it('fatal error: no new candidate starts after the first save failure', async () => {
    const tick = () => new Promise((r) => setTimeout(r, 1));
    const net: Record<string, Host> = {};
    const start: Candidate[] = [];
    for (let i = 1; i <= 20; i++) { net[`10.0.0.${i}`] = { snmp: true }; start.push(seed(`10.0.0.${i}`)); }
    let saves = 0;
    const { deps, calls } = fakeDeps(net, {}, {
      probeSnmp: async (ip) => { calls.probed.push(ip); await tick(); return { cred, sys }; },
      saveSnmp: async () => { saves++; throw new Error('db down'); },
    });
    await expect(runPipeline(opts({ start, concurrency: 2 }), deps)).rejects.toThrow('db down');
    await new Promise((r) => setTimeout(r, 30)); // let any straggling worker finish
    expect(saves).toBe(1);
    expect(calls.probed.length).toBeLessThanOrEqual(2); // only the candidates already in flight
    expect(calls.results).toEqual([]);
  });

  it('route+ARP IP that answers nothing is saved ARP-only; out-of-subnet route+ARP stays read-only', async () => {
    const { deps, calls } = fakeDeps({
      '10.0.0.254': { snmp: true, routes: ['10.0.0.1', '172.31.0.1'], arp: { '10.0.0.1': 'aa:bb:cc:dd:ee:01', '172.31.0.1': 'aa:bb:cc:dd:ee:02' } },
    });
    const r = await runPipeline(opts({ mode: 'background-passive', pingSweep: false, allowed: ['10.0.0.0/24'], start: [seed('10.0.0.254')] }), deps);
    expect(calls.saveArpOnly).toEqual([{ ip: '10.0.0.1', mac: 'aa:bb:cc:dd:ee:01' }]);
    expect(calls.probed).toContain('172.31.0.1');
    expect(calls.reached).toEqual([]);
    expect(r.readOnlyRouters).toEqual([]);
  });

  it('ignored re-check covers known devices: active upgrade is skipped if ignored during the probe', async () => {
    let ignoredNow = false;
    const known: Record<string, KnownDevice> = { '10.0.0.7': { id: 'k7', snmp: false, credential: null } };
    const { deps, calls } = fakeDeps({ '10.0.0.7': { snmp: true } }, known, {
      isIgnored: async () => ignoredNow,
      probeSnmp: async (ip) => { calls.probed.push(ip); ignoredNow = true; return { cred, sys }; },
    });
    const r = await runPipeline(opts({ mode: 'background-active', allowed: ['10.0.0.0/24'], start: [{ ip: '10.0.0.7', hop: 0, source: 'range' }] }), deps);
    expect(calls.probed).toEqual(['10.0.0.7']);
    expect(calls.saveSnmp).toEqual([]);
    expect(r.snmpResponders).toEqual([]);
  });

  it('shouldStop halts before the next hop', async () => {
    let stop = false;
    const { deps, calls } = fakeDeps({ '10.0.0.1': { snmp: true, routes: ['10.0.0.2'] }, '10.0.0.2': { snmp: true } }, {}, {
      shouldStop: () => stop,
      onResult: async () => { stop = true; },
    });
    await runPipeline(opts({ start: [seed('10.0.0.1')] }), deps);
    expect(calls.probed).toEqual(['10.0.0.1']);
  });

  it("router's own second interface (in its ARP table and routes) is never probed or saved", async () => {
    const { deps, calls } = fakeDeps({
      '10.0.0.1': { snmp: true, own: ['10.0.1.1'], routes: ['10.0.1.1', '10.0.1.254'], arp: { '10.0.1.1': 'aa:aa:aa:aa:aa:01', '10.0.1.20': 'aa:aa:aa:aa:aa:20' } },
      '10.0.1.1': { snmp: true, up: true },
      '10.0.1.254': { snmp: true },
      '10.0.1.20': { up: true },
    });
    await runPipeline(opts({ mode: 'background-active', allowed: ['10.0.0.0/16'], start: [seed('10.0.0.1')] }), deps);
    expect(calls.probed).not.toContain('10.0.1.1');
    expect(calls.reached).not.toContain('10.0.1.1');
    expect([...calls.saveSnmp, ...calls.saveReachable, ...calls.saveArpOnly.map((a) => a.ip)]).not.toContain('10.0.1.1');
    expect(calls.saveSnmp.sort()).toEqual(['10.0.0.1', '10.0.1.254']);
    expect(calls.saveReachable).toEqual(['10.0.1.20']);
  });

  it("own address queued earlier from another router's table is dropped once its owner is read", async () => {
    const { deps, calls } = fakeDeps({
      '10.0.0.254': { snmp: true, arp: { '10.0.1.1': 'aa:aa:aa:aa:aa:01' } }, // read first: queues 10.0.1.1 at hop 1
      '10.0.0.1': { snmp: true, own: ['10.0.1.1'] }, // read next (same hop): 10.0.1.1 is its own address
      '10.0.1.1': { snmp: true, up: true },
    });
    await runPipeline(opts({ allowed: ['10.0.0.0/16'], concurrency: 1, start: [seed('10.0.0.254'), seed('10.0.0.1')] }), deps);
    expect(calls.probed).not.toContain('10.0.1.1');
    expect(calls.saveSnmp).toEqual(['10.0.0.254', '10.0.0.1']);
    expect(calls.saveArpOnly).toEqual([]);
  });

  it('collects responders whose neighbour tables were truncated', async () => {
    const { deps } = fakeDeps({ '10.0.0.1': { snmp: true, truncated: ['route'] } });
    const r = await runPipeline(opts({ start: [seed('10.0.0.1')] }), deps);
    expect(r.truncatedTables).toEqual([{ ip: '10.0.0.1', table: 'route' }]);
  });
});
