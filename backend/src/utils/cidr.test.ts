import { describe, expect, it } from 'vitest';
import { expandTargets, inSpans, ipToInt, isReservedAddress, parseSpan, parseSpans } from './cidr.js';

describe('address spans', () => {
  it('matches CIDR spans without expanding', () => {
    expect(inSpans('10.200.3.4', parseSpans(['10.0.0.0/8']))).toBe(true);
    expect(inSpans('11.0.0.1', parseSpans(['10.0.0.0/8']))).toBe(false);
  });

  it('matches short ranges', () => {
    expect(inSpans('192.168.1.40', parseSpans(['192.168.1.10-50']))).toBe(true);
    expect(inSpans('192.168.1.51', parseSpans(['192.168.1.10-50']))).toBe(false);
  });

  it('parses a single IP and rejects garbage', () => {
    expect(parseSpan('172.16.0.5')).toEqual({ start: ipToInt('172.16.0.5'), end: ipToInt('172.16.0.5') });
    expect(() => parseSpan('nope')).toThrow(/Unrecognised/);
  });

  it('flags reserved addresses', () => {
    for (const ip of ['0.0.0.0', '255.255.255.255', '127.0.0.1', '169.254.9.9', '239.1.1.1']) {
      expect(isReservedAddress(ip)).toBe(true);
    }
    expect(isReservedAddress('10.0.0.1')).toBe(false);
  });

  it('keeps expandTargets behaviour', () => {
    expect(expandTargets(['10.0.0.0/30'], 10)).toEqual(['10.0.0.1', '10.0.0.2']);
  });
});
