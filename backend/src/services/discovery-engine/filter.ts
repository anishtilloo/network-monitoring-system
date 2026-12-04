import { inSpans, isReservedAddress, type IpSpan } from '../../utils/cidr.js';

export type CandidateSource = 'range' | 'seed' | 'arp' | 'route';
export type Candidate = { ip: string; hop: number; source: CandidateSource; mac?: string | null };
export type FilterContext = {
  mode: 'manual' | 'background';
  allowed: IpSpan[];
  excluded: IpSpan[];
  ignored: Set<string>;
  /** Single-IP targets and seeds typed by the user in a manual job (R16: not IPs expanded from a CIDR/range). */
  typed: Set<string>;
};
export type Decision = 'add' | 'read-only' | 'drop';

/** Decides what discovery does with a candidate IP. Rules are evaluated in order. */
export function decide(c: Candidate, ctx: FilterContext): Decision {
  if (isReservedAddress(c.ip)) return 'drop';
  if (ctx.mode === 'manual' && ctx.typed.has(c.ip)) return 'add';
  if (inSpans(c.ip, ctx.excluded) || ctx.ignored.has(c.ip)) return 'drop';
  if (c.source === 'seed') return 'add';
  if (ctx.mode === 'manual' && c.source === 'range') return 'add'; // manual targets are always scanned; only neighbours are limited
  if (ctx.mode === 'manual' && ctx.allowed.length === 0) return 'add';
  if (inSpans(c.ip, ctx.allowed)) return 'add';
  return c.source === 'route' ? 'read-only' : 'drop';
}
