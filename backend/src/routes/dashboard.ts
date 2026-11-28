import { Router } from 'express';
import { query } from '../db/pool.js';
import { requirePermission } from '../middleware/auth.js';
import { P } from '../rbac/permissions.js';
import { parse } from '../utils/http.js';
import { rangeSchema, RANGES } from './ranges.js';

const router = Router();

const CPU_WARN = 85;
const MEM_WARN = 90;

router.get('/summary', requirePermission(P.DASHBOARD_READ), async (_req, res) => {
  const [totals, byType, topCpu, topMem, topBw, issues, sites] = await Promise.all([
    query(`
      SELECT count(*)::int                                            AS total,
             count(*) FILTER (WHERE status='up')::int                 AS up,
             count(*) FILTER (WHERE status='down')::int               AS down,
             count(*) FILTER (WHERE NOT snmp_enabled)::int            AS unmanaged,
             round(avg(cpu_pct) FILTER (WHERE status='up')::numeric, 1) AS avg_cpu,
             round(avg(mem_pct) FILTER (WHERE status='up')::numeric, 1) AS avg_mem,
             COALESCE(sum(rx_bps) FILTER (WHERE status='up'), 0)      AS rx_bps,
             COALESCE(sum(tx_bps) FILTER (WHERE status='up'), 0)      AS tx_bps,
             round(avg(latency_ms) FILTER (WHERE status='up')::numeric, 1) AS avg_latency
        FROM devices`),
    query(`SELECT device_type AS type, count(*)::int AS count FROM devices GROUP BY 1 ORDER BY 2 DESC`),
    query(`SELECT id, COALESCE(display_name, hostname, host(ip)) AS name, host(ip) AS ip, cpu_pct AS value
             FROM devices WHERE status='up' AND cpu_pct IS NOT NULL ORDER BY cpu_pct DESC LIMIT 5`),
    query(`SELECT id, COALESCE(display_name, hostname, host(ip)) AS name, host(ip) AS ip, mem_pct AS value
             FROM devices WHERE status='up' AND mem_pct IS NOT NULL ORDER BY mem_pct DESC LIMIT 5`),
    query(`SELECT id, COALESCE(display_name, hostname, host(ip)) AS name, host(ip) AS ip,
                  rx_bps AS rx, tx_bps AS tx, COALESCE(rx_bps,0)+COALESCE(tx_bps,0) AS value
             FROM devices WHERE status='up' AND (rx_bps IS NOT NULL OR tx_bps IS NOT NULL)
            ORDER BY value DESC LIMIT 5`),
    query(
      `SELECT id, COALESCE(display_name, hostname, host(ip)) AS name, host(ip) AS ip, status, cpu_pct, mem_pct, last_polled_at,
              CASE WHEN status='down' THEN 'critical' ELSE 'warning' END AS severity,
              CASE WHEN status='down' THEN 'Device unreachable'
                   WHEN cpu_pct >= $1 THEN 'High CPU ' || round(cpu_pct::numeric) || '%'
                   ELSE 'High memory ' || round(mem_pct::numeric) || '%' END AS message
         FROM devices
        WHERE status='down' OR (snmp_enabled AND (cpu_pct >= $1 OR mem_pct >= $2))
        ORDER BY (status='down') DESC, greatest(cpu_pct, mem_pct) DESC NULLS LAST
        LIMIT 20`,
      [CPU_WARN, MEM_WARN],
    ),
    query(`SELECT count(*)::int AS n FROM locations`),
  ]);
  res.json({
    ...totals.rows[0],
    sites: sites.rows[0].n,
    by_type: byType.rows,
    top_cpu: topCpu.rows,
    top_mem: topMem.rows,
    top_bandwidth: topBw.rows,
    issues: issues.rows,
  });
});

/** Fleet-wide time series: total throughput, average CPU / memory, devices up. */
router.get('/timeseries', requirePermission(P.DASHBOARD_READ), async (req, res) => {
  const { range } = parse(rangeSchema, req.query);
  const r = RANGES[range];
  const { rows } = await query(
    `WITH per_device AS (
       SELECT date_bin($1::interval, ts, 'epoch') AS t, device_id,
              avg(rx_bps) AS rx, avg(tx_bps) AS tx, avg(cpu_pct) AS cpu, avg(mem_pct) AS mem, bool_or(up) AS up
         FROM device_metrics
        WHERE ts > now() - $2::interval
        GROUP BY 1, 2)
     SELECT t,
            COALESCE(sum(rx), 0) AS rx,
            COALESCE(sum(tx), 0) AS tx,
            round(avg(cpu)::numeric, 2) AS cpu,
            round(avg(mem)::numeric, 2) AS mem,
            count(*) FILTER (WHERE up)::int AS up,
            count(*) FILTER (WHERE NOT up)::int AS down
       FROM per_device GROUP BY t ORDER BY t`,
    [r.bucket, r.window],
  );
  res.json({ range, bucket: r.bucket, points: rows });
});

export default router;
