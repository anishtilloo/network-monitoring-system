import { describe, expect, it, vi } from 'vitest';

// discovery.ts pulls in Prisma at import time; the helpers under test are pure.
vi.mock('../db/prisma.js', () => ({ prisma: {}, isUniqueViolation: () => false }));

const { jobNote, startCandidates, typedIps } = await import('./discovery.js');
const { decide } = await import('./discovery-engine/filter.js');
const { expandTargets, parseSpans } = await import('../utils/cidr.js');

describe('typedIps (R16)', () => {
  it('keeps single-IPv4 targets and seeds, not IPs expanded from a CIDR or range', () => {
    const typed = typedIps(['10.0.0.5', ' 10.0.0.6 ', '10.0.1.0/30', '10.0.2.1-10.0.2.3'], ['10.0.3.1']);
    expect(typed).toEqual(new Set(['10.0.0.5', '10.0.0.6', '10.0.3.1']));
  });

  it('end to end: an ignored IP inside a scanned CIDR is dropped; the same IP typed alone is added', () => {
    const ignored = new Set(['10.0.1.2']);
    const ctx = (targets: string[]) => ({
      mode: 'manual' as const,
      allowed: [],
      excluded: parseSpans(['10.0.1.3']),
      ignored,
      typed: typedIps(targets, []),
    });
    const byRange = startCandidates(expandTargets(['10.0.1.0/29'], 4096), []);
    const decisions = Object.fromEntries(byRange.map((c) => [c.ip, decide(c, ctx(['10.0.1.0/29']))]));
    expect(decisions['10.0.1.2']).toBe('drop'); // ignored, not typed
    expect(decisions['10.0.1.3']).toBe('drop'); // excluded, not typed
    expect(decisions['10.0.1.4']).toBe('add');
    expect(decide({ ip: '10.0.1.2', hop: 0, source: 'range' }, ctx(['10.0.1.2']))).toBe('add');
    expect(decide({ ip: '10.0.1.3', hop: 0, source: 'range' }, ctx(['10.0.1.3']))).toBe('add');
  });
});

describe('jobNote', () => {
  it('is null when there is nothing to report', () => {
    expect(jobNote(false, [], 4096)).toBeNull();
  });
  it('reports truncated route and ARP tables', () => {
    const note = jobNote(false, [], 4096, [
      { ip: '10.0.0.1', table: 'route' },
      { ip: '10.0.0.2', table: 'arp' },
    ]);
    expect(note).toContain('Route table of 10.0.0.1 truncated at 10000 rows.');
    expect(note).toContain('ARP table of 10.0.0.2 truncated at 20000 rows.');
  });
});
