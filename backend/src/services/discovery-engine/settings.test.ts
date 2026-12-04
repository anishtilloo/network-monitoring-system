import { describe, expect, it } from 'vitest';
import { settingsSchema, settingsWarnings, validateSettings, type SettingsInput } from './settings.js';

const base = (over: Partial<SettingsInput> = {}): SettingsInput => ({ ...settingsSchema.parse({}), ...over });

describe('validateSettings', () => {
  it('accepts a huge allowed subnet as a filter (never expanded)', () => {
    const s = base({ allowedSubnets: ['10.0.0.0/8'], scanRanges: ['10.0.0.0/24'] });
    expect(validateSettings(s, 1)).toEqual([]);
  });
  it('accepts defaults with both loops off', () => {
    expect(validateSettings(base(), 0)).toEqual([]);
  });
  it('rejects scan ranges over the host limit', () => {
    const errs = validateSettings(base({ scanRanges: ['10.0.0.0/16'] }), 1);
    expect(errs.join(' ')).toContain('4096');
  });
  it('rejects unparseable subnets and excluded ranges', () => {
    expect(validateSettings(base({ allowedSubnets: ['nope'] }), 1)).not.toEqual([]);
    expect(validateSettings(base({ excludedRanges: ['10.0.0.0/99'] }), 1)).not.toEqual([]);
  });
  it('requires an allowed subnet to enable passive', () => {
    expect(validateSettings(base({ passiveEnabled: true }), 1)).not.toEqual([]);
  });
  it('requires a readable credential to enable active', () => {
    const s = base({ activeEnabled: true, allowedSubnets: ['10.0.0.0/8'] });
    expect(validateSettings(s, 0)).not.toEqual([]);
    expect(validateSettings(s, 1)).toEqual([]);
  });
  it('enforces interval and hop bounds', () => {
    expect(validateSettings(base({ passiveIntervalMin: 2 }), 1)).not.toEqual([]);
    expect(validateSettings(base({ activeIntervalMin: 29 }), 1)).not.toEqual([]);
    expect(validateSettings(base({ maxHops: 6 }), 1)).not.toEqual([]);
    expect(validateSettings(base({ passiveIntervalMin: 5, activeIntervalMin: 30, maxHops: 5 }), 1)).toEqual([]);
  });
  it('requires IPv4 seeds and DNS servers', () => {
    expect(validateSettings(base({ seedIps: ['router.local'] }), 1)).not.toEqual([]);
    expect(validateSettings(base({ dnsServers: ['dns.local'] }), 1)).not.toEqual([]);
    expect(validateSettings(base({ seedIps: ['10.0.0.1'], dnsServers: ['1.1.1.1'] }), 1)).toEqual([]);
  });
});

describe('settingsWarnings', () => {
  it('is empty for defaults and for scan ranges inside the allowed subnets', () => {
    expect(settingsWarnings(base())).toEqual([]);
    expect(settingsWarnings(base({ allowedSubnets: ['10.0.0.0/16'], scanRanges: ['10.0.1.0/24', '10.0.2.5'] }))).toEqual([]);
  });
  it('warns when a scan range lies wholly or partly outside the allowed subnets', () => {
    const w = settingsWarnings(base({ allowedSubnets: ['10.0.0.0/25'], scanRanges: ['192.168.1.0/28', '10.0.0.0/24'] }));
    expect(w).toHaveLength(2);
    expect(w[0]).toContain('Scan range 192.168.1.0/28 lies outside');
    expect(w[1]).toContain('Part of scan range 10.0.0.0/24');
  });
  it('warns for passive with Max hops 0, not when passive is off', () => {
    expect(settingsWarnings(base({ passiveEnabled: true, maxHops: 0, allowedSubnets: ['10.0.0.0/8'] })).join(' ')).toContain('Max hops 0');
    expect(settingsWarnings(base({ passiveEnabled: false, maxHops: 0 }))).toEqual([]);
  });
  it('ignores entries that do not parse (validateSettings reports those)', () => {
    expect(settingsWarnings(base({ allowedSubnets: ['nope', '10.0.0.0/24'], scanRanges: ['bad', '10.0.0.0/28'] }))).toEqual([]);
  });
});
