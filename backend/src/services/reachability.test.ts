import net from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkReachability, DEFAULT_TCP_PORTS, DISCOVERY_REACH_OPTS, DISCOVERY_TCP_PORTS } from './reachability.js';

describe('reachability options', () => {
  let server: net.Server;
  let port: number;

  beforeAll(async () => {
    server = net.createServer((s) => s.destroy());
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as net.AddressInfo).port;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it('skips ICMP with icmpAttempts 0 and finds the open port over tcp', async () => {
    const r = await checkReachability('127.0.0.1', { icmpAttempts: 0, ports: [port] });
    expect(r.up).toBe(true);
    expect(r.method).toBe('tcp');
  });

  it('DISCOVERY_TCP_PORTS extends the default list', () => {
    for (const p of DEFAULT_TCP_PORTS) expect(DISCOVERY_TCP_PORTS).toContain(p);
    for (const p of [3389, 5985, 9100, 515, 631, 554, 8443, 23]) expect(DISCOVERY_TCP_PORTS).toContain(p);
    expect(DEFAULT_TCP_PORTS).toEqual([80, 443, 22, 53, 445, 139, 8080, 62078, 5353]);
  });

  it('DISCOVERY_REACH_OPTS has the specified values', () => {
    expect(DISCOVERY_REACH_OPTS).toEqual({ timeoutMs: 1000, icmpAttempts: 3, ports: DISCOVERY_TCP_PORTS });
  });
});
