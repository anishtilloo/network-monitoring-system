import { execFile } from 'node:child_process';
import net from 'node:net';

/**
 * "Is this host online?" — independent of SNMP.
 * 1. ICMP echo via the system `ping` binary (works unprivileged on macOS and in Docker
 *    thanks to net.ipv4.ping_group_range).
 * 2. If ICMP is blocked/unavailable, a TCP connect to a few common ports. A connection that is
 *    *refused* still proves the host is alive (it answered with a RST).
 */
export interface Reachability {
  up: boolean;
  method: 'icmp' | 'tcp' | null;
  rttMs: number | null;
}

const isMac = process.platform === 'darwin';
let pingUsable = true; // flips to false if the binary is missing / not permitted

function icmpPing(ip: string, timeoutMs: number): Promise<number | null> {
  if (!pingUsable) return Promise.resolve(null);
  // macOS: -W is milliseconds; Linux iputils/busybox: -W is seconds
  const args = isMac ? ['-n', '-c', '1', '-W', String(timeoutMs), ip] : ['-n', '-c', '1', '-W', String(Math.max(1, Math.round(timeoutMs / 1000))), ip];
  return new Promise((resolve) => {
    execFile('ping', args, { timeout: timeoutMs + 1500 }, (err, stdout, stderr) => {
      const out = `${stdout}${stderr}`;
      if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT' || /operation not permitted|permission denied/i.test(out)) {
        pingUsable = false;
        return resolve(null);
      }
      const m = out.match(/time[=<]\s*([\d.]+)\s*ms/);
      resolve(!err && m ? Number(m[1]) : null);
    });
  });
}

export const DEFAULT_TCP_PORTS = [80, 443, 22, 53, 445, 139, 8080, 62078 /* iOS lockdown */, 5353];
export const DISCOVERY_TCP_PORTS = [...DEFAULT_TCP_PORTS, 3389, 5985, 9100, 515, 631, 554, 8443, 23];
export const DISCOVERY_REACH_OPTS = { timeoutMs: 1000, icmpAttempts: 3, ports: DISCOVERY_TCP_PORTS };

function tcpProbe(ip: string, port: number, timeoutMs: number): Promise<number | null> {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const sock = net.connect({ host: ip, port });
    const done = (alive: boolean) => {
      sock.destroy();
      resolve(alive ? Math.round((performance.now() - t0) * 10) / 10 : null);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', (e: NodeJS.ErrnoException) => done(e.code === 'ECONNREFUSED'));
  });
}

export async function checkReachability(
  ip: string,
  opts: { timeoutMs?: number; tcpFallback?: boolean; icmpAttempts?: number; ports?: number[] } = {},
): Promise<Reachability> {
  const timeoutMs = opts.timeoutMs ?? 1000;
  const attempts = opts.icmpAttempts ?? 1;
  const ports = opts.ports ?? DEFAULT_TCP_PORTS;
  for (let i = 0; i < attempts && pingUsable; i++) {
    const rtt = await icmpPing(ip, timeoutMs);
    if (rtt != null) return { up: true, method: 'icmp', rttMs: rtt };
  }
  if (opts.tcpFallback === false) return { up: false, method: null, rttMs: null };

  // Race the TCP probes; first success wins
  const results = await Promise.all(ports.map((p) => tcpProbe(ip, p, timeoutMs)));
  const best = results.filter((r): r is number => r != null).sort((a, b) => a - b)[0];
  return best != null ? { up: true, method: 'tcp', rttMs: best } : { up: false, method: null, rttMs: null };
}
