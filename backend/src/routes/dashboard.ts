import { Router } from 'express';
import { prisma, type Prisma } from '../db/prisma.js';
import { fleetSeries } from '../db/timeseries.js';
import { requirePermission } from '../middleware/auth.js';
import { P } from '../rbac/permissions.js';
import { parse } from '../utils/http.js';
import { round } from '../utils/math.js';
import { rangeSchema, RANGES } from './ranges.js';

const router = Router();

const CPU_WARN = 85;
const MEM_WARN = 90;

const nameSelect = { id: true, display_name: true, hostname: true, ip: true } satisfies Prisma.DeviceSelect;
const displayName = (d: { display_name: string | null; hostname: string | null; ip: string }) =>
  d.display_name ?? d.hostname ?? d.ip;
const nonNull = (...xs: (number | null)[]) => xs.filter((x): x is number => x != null);

router.get('/summary', requirePermission(P.DASHBOARD_READ), async (_req, res) => {
  const up = { status: 'up' } satisfies Prisma.DeviceWhereInput;
  const [total, upCount, downCount, unmanaged, upAgg, byType, topCpu, topMem, withTraffic, issueRows, sites] =
    await Promise.all([
      prisma.device.count(),
      prisma.device.count({ where: up }),
      prisma.device.count({ where: { status: 'down' } }),
      prisma.device.count({ where: { snmp_enabled: false } }),
      prisma.device.aggregate({
        where: up,
        _avg: { cpu_pct: true, mem_pct: true, latency_ms: true },
        _sum: { rx_bps: true, tx_bps: true },
      }),
      prisma.device.groupBy({
        by: ['device_type'],
        _count: { _all: true },
        orderBy: { _count: { device_type: 'desc' } },
      }),
      prisma.device.findMany({
        where: { ...up, cpu_pct: { not: null } },
        select: { ...nameSelect, cpu_pct: true },
        orderBy: { cpu_pct: 'desc' },
        take: 5,
      }),
      prisma.device.findMany({
        where: { ...up, mem_pct: { not: null } },
        select: { ...nameSelect, mem_pct: true },
        orderBy: { mem_pct: 'desc' },
        take: 5,
      }),
      // Ranked by rx + tx, which Prisma cannot order by, so sort in memory
      prisma.device.findMany({
        where: { ...up, OR: [{ rx_bps: { not: null } }, { tx_bps: { not: null } }] },
        select: { ...nameSelect, rx_bps: true, tx_bps: true },
      }),
      prisma.device.findMany({
        where: {
          OR: [
            { status: 'down' },
            { snmp_enabled: true, OR: [{ cpu_pct: { gte: CPU_WARN } }, { mem_pct: { gte: MEM_WARN } }] },
          ],
        },
        select: { ...nameSelect, status: true, cpu_pct: true, mem_pct: true, last_polled_at: true },
      }),
      prisma.location.count(),
    ]);

  const topBandwidth = withTraffic
    .map((d) => ({ id: d.id, name: displayName(d), ip: d.ip, rx: d.rx_bps, tx: d.tx_bps, value: (d.rx_bps ?? 0) + (d.tx_bps ?? 0) }))
    .sort((a, b) => b.value - a.value)
    .slice(0, 5);

  // Down first, then by the worse of CPU / memory (devices with neither last)
  const peak = (d: { cpu_pct: number | null; mem_pct: number | null }) => {
    const v = nonNull(d.cpu_pct, d.mem_pct);
    return v.length ? Math.max(...v) : -Infinity;
  };
  const issues = issueRows
    .sort((a, b) => Number(b.status === 'down') - Number(a.status === 'down') || peak(b) - peak(a))
    .slice(0, 20)
    .map((d) => ({
      id: d.id,
      name: displayName(d),
      ip: d.ip,
      status: d.status,
      cpu_pct: d.cpu_pct,
      mem_pct: d.mem_pct,
      last_polled_at: d.last_polled_at,
      severity: d.status === 'down' ? 'critical' : 'warning',
      message:
        d.status === 'down'
          ? 'Device unreachable'
          : d.cpu_pct != null && d.cpu_pct >= CPU_WARN
            ? `High CPU ${round(d.cpu_pct)}%`
            : `High memory ${round(d.mem_pct)}%`,
    }));

  res.json({
    total,
    up: upCount,
    down: downCount,
    unmanaged,
    avg_cpu: round(upAgg._avg.cpu_pct, 1),
    avg_mem: round(upAgg._avg.mem_pct, 1),
    rx_bps: upAgg._sum.rx_bps ?? 0,
    tx_bps: upAgg._sum.tx_bps ?? 0,
    avg_latency: round(upAgg._avg.latency_ms, 1),
    sites,
    by_type: byType.map((t) => ({ type: t.device_type, count: t._count._all })),
    top_cpu: topCpu.map((d) => ({ id: d.id, name: displayName(d), ip: d.ip, value: d.cpu_pct })),
    top_mem: topMem.map((d) => ({ id: d.id, name: displayName(d), ip: d.ip, value: d.mem_pct })),
    top_bandwidth: topBandwidth,
    issues,
  });
});

/** Fleet-wide time series: total throughput, average CPU / memory, devices up. */
router.get('/timeseries', requirePermission(P.DASHBOARD_READ), async (req, res) => {
  const { range } = parse(rangeSchema, req.query);
  const r = RANGES[range];
  res.json({ range, bucket: r.bucket, points: await fleetSeries(r.bucket, r.window) });
});

export default router;
