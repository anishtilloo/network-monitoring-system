import net from 'node:net';

const ipToInt = (ip: string) => ip.split('.').reduce((acc, o) => (acc << 8) + Number(o), 0) >>> 0;
const intToIp = (n: number) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');

/**
 * Expand discovery targets into individual IPv4 addresses.
 * Supports: "10.0.0.0/24", "10.0.0.10-10.0.0.50", "10.0.0.10-50", "10.0.0.5"
 */
export function expandTargets(targets: string[], maxHosts: number): string[] {
  const out = new Set<string>();
  const add = (n: number) => {
    out.add(intToIp(n));
    if (out.size > maxHosts) throw new Error(`Target list exceeds the limit of ${maxHosts} hosts; scan smaller ranges`);
  };

  for (const raw of targets) {
    const t = raw.trim();
    if (!t) continue;

    if (t.includes('/')) {
      const [base, bitsStr] = t.split('/');
      const bits = Number(bitsStr);
      if (!net.isIPv4(base) || !Number.isInteger(bits) || bits < 8 || bits > 32) throw new Error(`Invalid CIDR: ${t}`);
      const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
      const network = (ipToInt(base) & mask) >>> 0;
      const size = 2 ** (32 - bits);
      if (size > maxHosts + 2) throw new Error(`${t} has ${size} addresses; the limit is ${maxHosts}`);
      // Skip network and broadcast addresses for normal subnets
      const [start, end] = bits >= 31 ? [network, network + size - 1] : [network + 1, network + size - 2];
      for (let n = start; n <= end; n++) add(n);
    } else if (t.includes('-')) {
      const [a, b] = t.split('-').map((s) => s.trim());
      if (!net.isIPv4(a)) throw new Error(`Invalid range: ${t}`);
      const end = net.isIPv4(b) ? b : /^\d{1,3}$/.test(b) ? a.split('.').slice(0, 3).concat(b).join('.') : null;
      if (!end || !net.isIPv4(end)) throw new Error(`Invalid range: ${t}`);
      const s = ipToInt(a);
      const e = ipToInt(end);
      if (e < s) throw new Error(`Invalid range (end before start): ${t}`);
      for (let n = s; n <= e; n++) add(n);
    } else if (net.isIPv4(t)) {
      add(ipToInt(t));
    } else {
      throw new Error(`Unrecognised target: ${t}`);
    }
  }
  return [...out];
}

/** Run async tasks over items with bounded concurrency. */
export async function mapLimit<T>(items: T[], limit: number, fn: (item: T, i: number) => Promise<void>, shouldStop?: () => boolean) {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      if (shouldStop?.()) return;
      const i = next++;
      await fn(items[i], i);
    }
  });
  await Promise.all(workers);
}
