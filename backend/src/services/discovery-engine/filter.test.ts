import { describe, expect, it } from 'vitest';
import { parseSpans } from '../../utils/cidr.js';
import { decide, type Candidate, type FilterContext } from './filter.js';

const ctx = (o: Partial<Omit<FilterContext, 'allowed' | 'excluded'>> & { allowed?: string[]; excluded?: string[] } = {}): FilterContext => ({
  mode: o.mode ?? 'background',
  allowed: parseSpans(o.allowed ?? []),
  excluded: parseSpans(o.excluded ?? []),
  ignored: o.ignored ?? new Set(),
  typed: o.typed ?? new Set(),
});
const cand = (ip: string, source: Candidate['source'], hop = 0): Candidate => ({ ip, hop, source });

describe('decide', () => {
  it('rule 1: reserved addresses are dropped, even when typed', () => {
    expect(decide(cand('127.0.0.1', 'range'), ctx({ mode: 'manual', typed: new Set(['127.0.0.1']) }))).toBe('drop');
    expect(decide(cand('169.254.1.1', 'seed'), ctx())).toBe('drop');
  });
  it('rule 2: typed overrides excluded and ignored in manual mode', () => {
    const c = ctx({ mode: 'manual', allowed: ['10.0.0.0/24'], excluded: ['10.0.0.0/24'], ignored: new Set(['10.0.0.5']), typed: new Set(['10.0.0.5']) });
    expect(decide(cand('10.0.0.5', 'range'), c)).toBe('add');
  });
  it('rule 2: typed is ignored in background mode', () => {
    expect(decide(cand('10.0.0.5', 'arp'), ctx({ ignored: new Set(['10.0.0.5']), typed: new Set(['10.0.0.5']), allowed: ['10.0.0.0/24'] }))).toBe('drop');
  });
  it('rule 3: excluded and ignored are dropped', () => {
    expect(decide(cand('10.0.0.5', 'arp'), ctx({ allowed: ['10.0.0.0/24'], excluded: ['10.0.0.0/28'] }))).toBe('drop');
    expect(decide(cand('10.0.0.50', 'arp'), ctx({ allowed: ['10.0.0.0/24'], ignored: new Set(['10.0.0.50']) }))).toBe('drop');
  });
  it('rule 3: ignored IP not typed in manual mode is dropped', () => {
    expect(decide(cand('10.0.0.50', 'arp'), ctx({ mode: 'manual', allowed: ['10.0.0.0/24'], ignored: new Set(['10.0.0.50']) }))).toBe('drop');
  });
  it('rule 4: seed is added even outside allowed', () => {
    expect(decide(cand('172.31.0.1', 'seed'), ctx({ allowed: ['10.0.0.0/24'] }))).toBe('add');
  });
  it('rule 4: seed that is excluded is dropped', () => {
    expect(decide(cand('172.31.0.1', 'seed'), ctx({ excluded: ['172.31.0.0/24'] }))).toBe('drop');
  });
  it('rule 5: manual with empty allowed adds everything', () => {
    const c = ctx({ mode: 'manual' });
    expect(decide(cand('8.8.8.8', 'arp'), c)).toBe('add');
    expect(decide(cand('8.8.4.4', 'route'), c)).toBe('add');
    expect(decide(cand('1.1.1.1', 'range'), c)).toBe('add');
  });
  it('rule 5 does not apply in background with empty allowed', () => {
    expect(decide(cand('8.8.8.8', 'arp'), ctx())).toBe('drop');
    expect(decide(cand('8.8.8.8', 'route'), ctx())).toBe('read-only');
  });
  it('rule 6: in allowed is added', () => {
    expect(decide(cand('10.0.0.9', 'arp'), ctx({ allowed: ['10.0.0.0/24'] }))).toBe('add');
    expect(decide(cand('10.0.0.9', 'route'), ctx({ allowed: ['10.0.0.0/24'] }))).toBe('add');
  });
  it('rule 7: background out-of-subnet route is read-only, arp is dropped', () => {
    const c = ctx({ allowed: ['10.0.0.0/24'] });
    expect(decide(cand('172.31.0.1', 'route', 1), c)).toBe('read-only');
    expect(decide(cand('172.31.0.9', 'arp', 1), c)).toBe('drop');
  });
  it('rule 7: manual with non-empty allowed behaves the same (R4)', () => {
    const c = ctx({ mode: 'manual', allowed: ['10.0.0.0/24'] });
    expect(decide(cand('172.31.0.1', 'route', 1), c)).toBe('read-only');
    expect(decide(cand('172.31.0.9', 'arp', 1), c)).toBe('drop');
  });
  it('rule 7: typed range IP in manual mode with allowed is added', () => {
    const c = ctx({ mode: 'manual', allowed: ['10.0.0.0/24'], typed: new Set(['192.168.1.5']) });
    expect(decide(cand('192.168.1.5', 'range'), c)).toBe('add');
  });
  it('R16: manual range-expanded IP (not typed) is scanned outside allowed but obeys excluded and ignored', () => {
    const c = ctx({ mode: 'manual', allowed: ['10.0.0.0/24'], excluded: ['192.168.1.0/28'], ignored: new Set(['192.168.1.50']) });
    expect(decide(cand('192.168.1.20', 'range'), c)).toBe('add');
    expect(decide(cand('192.168.1.5', 'range'), c)).toBe('drop');
    expect(decide(cand('192.168.1.50', 'range'), c)).toBe('drop');
  });
  it('background active range IP outside allowed is dropped', () => {
    expect(decide(cand('192.168.1.20', 'range'), ctx({ allowed: ['10.0.0.0/24'] }))).toBe('drop');
  });
  it('ignored IP typed in manual job is added; in background is dropped', () => {
    const ignored = new Set(['10.0.0.7']);
    expect(decide(cand('10.0.0.7', 'range'), ctx({ mode: 'manual', ignored, typed: new Set(['10.0.0.7']) }))).toBe('add');
    expect(decide(cand('10.0.0.7', 'range'), ctx({ ignored, allowed: ['10.0.0.0/24'] }))).toBe('drop');
  });
});
