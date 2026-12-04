import { beforeEach, describe, expect, it, vi } from 'vitest';

const prismaMock = vi.hoisted(() => ({
  discoveryJob: {
    create: vi.fn(async () => ({ id: 'job-1' })),
    update: vi.fn(async () => ({})),
    findMany: vi.fn(async () => [] as { id: string }[]),
    deleteMany: vi.fn(async () => ({ count: 0 })),
  },
  discoverySettings: { updateMany: vi.fn(async () => ({ count: 1 })) },
  discoveryIgnoredIp: { findMany: vi.fn(async () => []) },
  device: { findMany: vi.fn(async () => []) },
}));
const settingsMock = vi.hoisted(() => ({
  getSettings: vi.fn(),
  resolveCredentials: vi.fn(),
}));

vi.mock('../../db/prisma.js', () => ({ prisma: prismaMock, isUniqueViolation: () => false }));
vi.mock('./settings.js', () => settingsMock);

const { cancelBackground, dueKinds, runBackground } = await import('./scheduler.js');
const { UNREADABLE_HINT } = await import('../credentials.js');

const MIN = 60_000;
const boot = new Date('2026-11-28T10:00:00Z');
const at = (ms: number) => new Date(boot.getTime() + ms);
const idle = { passive: false, active: false };
const base = {
  passive_enabled: true,
  passive_interval_min: 15,
  last_passive_at: null as Date | null,
  active_enabled: false,
  active_interval_min: 120,
  last_active_at: null as Date | null,
};

describe('dueKinds', () => {
  it('passive never run: not due 30 s after boot, due after 60 s', () => {
    expect(dueKinds(base, at(30_000), boot, idle)).toEqual([]);
    expect(dueKinds(base, at(61_000), boot, idle)).toEqual(['passive']);
  });

  it('passive is due one interval after the last run', () => {
    const now = at(600 * MIN);
    expect(dueKinds({ ...base, last_passive_at: new Date(now.getTime() - 14 * MIN) }, now, boot, idle)).toEqual([]);
    expect(dueKinds({ ...base, last_passive_at: new Date(now.getTime() - 16 * MIN) }, now, boot, idle)).toEqual(['passive']);
  });

  it('nothing is due while disabled', () => {
    expect(dueKinds({ ...base, passive_enabled: false }, at(600 * MIN), boot, idle)).toEqual([]);
  });

  it('nothing is due while that kind is running', () => {
    expect(dueKinds(base, at(600 * MIN), boot, { passive: true, active: false })).toEqual([]);
    const both = { ...base, active_enabled: true };
    expect(dueKinds(both, at(600 * MIN), boot, { passive: true, active: false })).toEqual(['active']);
  });

  it('R11: a stale last run time after a restart waits until boot + 60 s (both kinds)', () => {
    const stale = new Date(boot.getTime() - 2 * 24 * 60 * MIN);
    const both = { ...base, active_enabled: true, last_passive_at: stale, last_active_at: stale };
    expect(dueKinds(both, at(5_000), boot, idle)).toEqual([]);
    expect(dueKinds(both, at(61_000), boot, idle)).toEqual(['passive', 'active']);
  });

  it('active never run: due one interval after boot', () => {
    const s = { ...base, passive_enabled: false, active_enabled: true };
    expect(dueKinds(s, at(119 * MIN), boot, idle)).toEqual([]);
    expect(dueKinds(s, at(121 * MIN), boot, idle)).toEqual(['active']);
  });
});

describe('runBackground', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    settingsMock.getSettings.mockResolvedValue({
      id: 1,
      ...base,
      allowed_subnets: ['172.30.0.0/24'],
      scan_ranges: [],
      seed_ips: ['172.30.0.11'],
      excluded_ranges: [],
      credential_ids: [1],
      max_hops: 3,
      resolve_dns: false,
      dns_servers: [],
      updated_at: new Date(),
      updated_by: null,
    });
  });

  it('marks the job failed with the unreadable-credential hint and resolves (Review Focus 4)', async () => {
    settingsMock.resolveCredentials.mockResolvedValue({ creds: [], unreadable: ['lab-v2c'] });
    const run = vi.fn();

    await expect(runBackground('passive', run)).resolves.toBeUndefined();

    expect(run).not.toHaveBeenCalled();
    expect(prismaMock.discoveryJob.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ trigger: 'passive', created_by: null, credential_ids: [1] }) }),
    );
    const failed = prismaMock.discoveryJob.update.mock.calls.map((c: any[]) => c[0].data).find((d: any) => d.status === 'failed');
    expect(failed).toBeDefined();
    expect(failed.error).toContain(UNREADABLE_HINT);
    // A broken config must not retry every tick: the run time is still recorded
    expect(prismaMock.discoverySettings.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { last_passive_at: expect.any(Date) } }),
    );
  });

  it('never throws, even when the pipeline does', async () => {
    settingsMock.resolveCredentials.mockResolvedValue({ creds: [{ id: 1, version: '2c', port: 161, community: 'x' }], unreadable: [] });
    const run = vi.fn(async () => {
      throw new Error('boom');
    });

    await expect(runBackground('active', run)).resolves.toBeUndefined();

    expect(run).toHaveBeenCalledOnce();
    const failed = prismaMock.discoveryJob.update.mock.calls.map((c: any[]) => c[0].data).find((d: any) => d.status === 'failed');
    expect(failed?.error).toBe('boom');
    expect(prismaMock.discoverySettings.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { last_active_at: expect.any(Date) } }),
    );
  });

  it('R17: cancelBackground stops the run in progress and finishes the job as cancelled', async () => {
    settingsMock.resolveCredentials.mockResolvedValue({ creds: [{ id: 1, version: '2c', port: 161, community: 'x' }], unreadable: [] });
    let stopBefore: boolean | null = null;
    let stopAfter: boolean | null = null;
    const run = vi.fn(async (_opts: unknown, deps: { shouldStop(): boolean }) => {
      stopBefore = deps.shouldStop();
      expect(cancelBackground('some-other-job')).toBe(false);
      expect(cancelBackground('job-1')).toBe(true);
      stopAfter = deps.shouldStop();
      return { scanned: 0, found: 0, created: 0, capped: false, readOnlyRouters: [], truncatedTables: [], snmpResponders: [], unmanagedIds: [] };
    });

    await runBackground('active', run as never);

    expect(stopBefore).toBe(false);
    expect(stopAfter).toBe(true);
    const final = prismaMock.discoveryJob.update.mock.calls.map((c: any[]) => c[0].data).find((d: any) => d.finished_at);
    expect(final?.status).toBe('cancelled');
    expect(cancelBackground('job-1')).toBe(false); // no longer running
  });

  it('a later run of the same kind starts uncancelled', async () => {
    settingsMock.resolveCredentials.mockResolvedValue({ creds: [{ id: 1, version: '2c', port: 161, community: 'x' }], unreadable: [] });
    const run = vi.fn(async () => ({ scanned: 0, found: 0, created: 0, capped: false, readOnlyRouters: [], truncatedTables: [], snmpResponders: [], unmanagedIds: [] }));
    await runBackground('active', run as never);
    const final = prismaMock.discoveryJob.update.mock.calls.map((c: any[]) => c[0].data).find((d: any) => d.finished_at);
    expect(final?.status).toBe('completed');
  });
});
