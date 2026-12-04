export function formatBps(v: number | null | undefined, digits = 1): string {
  if (v == null || Number.isNaN(v)) return '—';
  const units = ['bps', 'Kbps', 'Mbps', 'Gbps', 'Tbps'];
  let i = 0;
  let n = Number(v);
  while (n >= 1000 && i < units.length - 1) {
    n /= 1000;
    i++;
  }
  return `${n.toFixed(i === 0 ? 0 : digits)} ${units[i]}`;
}

export function formatBytes(v: number | null | undefined, digits = 1): string {
  if (v == null) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let n = Number(v);
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(i === 0 ? 0 : digits)} ${units[i]}`;
}

export function formatPct(v: number | null | undefined, digits = 0): string {
  return v == null ? '—' : `${Number(v).toFixed(digits)}%`;
}

export function formatUptime(seconds: number | null | undefined): string {
  if (seconds == null) return '—';
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
}

export function timeAgo(ts: string | Date | null | undefined): string {
  if (!ts) return 'never';
  const s = Math.max(0, (Date.now() - new Date(ts).getTime()) / 1000);
  if (s < 60) return `${Math.floor(s)}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export function formatDateTime(ts: string | Date | null | undefined): string {
  if (!ts) return '—';
  return new Date(ts).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

/** Colour for a utilisation percentage. */
export function levelColor(pct: number | null | undefined): string {
  if (pct == null) return 'var(--idle)';
  if (pct >= 90) return 'var(--crit)';
  if (pct >= 75) return 'var(--warn)';
  return 'var(--ok)';
}

export const DEVICE_TYPE_LABEL: Record<string, string> = {
  router: 'Router',
  switch: 'Switch',
  firewall: 'Firewall',
  server: 'Server',
  'access-point': 'Access point',
  printer: 'Printer',
  storage: 'Storage',
  unknown: 'Unknown',
};

export const deviceName = (d: { display_name?: string | null; hostname?: string | null; sys_name?: string | null; dns_name?: string | null; ip: string }) =>
  d.display_name || d.hostname || d.sys_name || d.dns_name || d.ip;

export function formatMs(v: number | null | undefined): string {
  if (v == null) return '—';
  return v < 1 ? '<1 ms' : `${v < 10 ? Number(v).toFixed(1) : Math.round(v)} ms`;
}
