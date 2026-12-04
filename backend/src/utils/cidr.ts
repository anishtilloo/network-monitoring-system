import net from 'node:net';

export const ipToInt = (ip: string) => ip.split('.').reduce((acc, o) => (acc << 8) + Number(o), 0) >>> 0;
export const intToIp = (n: number) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');

export type IpSpan = { start: number; end: number };

/** Parse one target into an inclusive numeric span (never expands). `bits` is set for CIDR targets. */
function parseTarget(raw: string): { span: IpSpan; bits?: number } {
  const t = raw.trim();

  if (t.includes('/')) {
    const [base, bitsStr] = t.split('/');
    const bits = Number(bitsStr);
    if (!net.isIPv4(base) || !/^\d{1,2}$/.test(bitsStr) || bits > 32) throw new Error(`Invalid CIDR: ${t}`);
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    const start = (ipToInt(base) & mask) >>> 0;
    return { span: { start, end: (start + 2 ** (32 - bits) - 1) >>> 0 }, bits };
  }
  if (t.includes('-')) {
    const [a, b] = t.split('-').map((s) => s.trim());
    if (!net.isIPv4(a)) throw new Error(`Invalid range: ${t}`);
    const end = net.isIPv4(b) ? b : /^\d{1,3}$/.test(b) ? a.split('.').slice(0, 3).concat(b).join('.') : null;
    if (!end || !net.isIPv4(end)) throw new Error(`Invalid range: ${t}`);
    const s = ipToInt(a);
    const e = ipToInt(end);
    if (e < s) throw new Error(`Invalid range (end before start): ${t}`);
    return { span: { start: s, end: e } };
  }
  if (net.isIPv4(t)) {
    const n = ipToInt(t);
    return { span: { start: n, end: n } };
  }
  throw new Error(`Unrecognised target: ${t}`);
}

/** Parse a CIDR, range, "a.b.c.d-N" or single IP into an inclusive span without expanding it. */
export function parseSpan(target: string): IpSpan {
  return parseTarget(target).span;
}

export function parseSpans(targets: string[]): IpSpan[] {
  return targets.map((t) => t.trim()).filter(Boolean).map(parseSpan);
}

export function inSpans(ip: string, spans: IpSpan[]): boolean {
  if (!net.isIPv4(ip)) return false;
  const n = ipToInt(ip);
  return spans.some((s) => n >= s.start && n <= s.end);
}

const RESERVED_SPANS = ['0.0.0.0', '255.255.255.255', '127.0.0.0/8', '169.254.0.0/16', '224.0.0.0/4'].map(parseSpan);

/** Addresses discovery must always drop: unspecified, broadcast, loopback, link-local, multicast. */
export function isReservedAddress(ip: string): boolean {
  return inSpans(ip, RESERVED_SPANS);
}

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

    const { span, bits } = parseTarget(t);
    let { start, end } = span;
    if (bits !== undefined) {
      if (bits < 8) throw new Error(`Invalid CIDR: ${t}`);
      const size = 2 ** (32 - bits);
      if (size > maxHosts + 2) throw new Error(`${t} has ${size} addresses; the limit is ${maxHosts}`);
      // Skip network and broadcast addresses for normal subnets
      if (bits < 31) [start, end] = [start + 1, end - 1];
    }
    for (let n = start; n <= end; n++) add(n);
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
