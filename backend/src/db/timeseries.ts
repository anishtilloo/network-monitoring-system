import { prisma } from './prisma.js';

/*
 * Time-bucketed metric history. This is the only place the API uses SQL directly: Prisma's
 * query API has no equivalent of Postgres `date_bin`, and bucketing in JS would mean loading
 * every raw sample (tens of thousands of rows per device for 30 days) into memory.
 *
 * Queries use Prisma's tagged-template `$queryRaw`, so every value is sent as a bound
 * parameter. Aggregates are cast to float8 / int so they come back as JS numbers.
 */

export interface DeviceMetricPoint {
  t: Date;
  cpu: number | null;
  mem: number | null;
  mem_used: number | null;
  mem_total: number | null;
  rx: number | null;
  tx: number | null;
  latency: number | null;
  up: boolean;
}

export function deviceMetricSeries(deviceId: string, bucket: string, window: string) {
  return prisma.$queryRaw<DeviceMetricPoint[]>`
    SELECT date_bin(${bucket}::interval, ts, 'epoch')       AS t,
           round(avg(cpu_pct)::numeric, 2)::float8          AS cpu,
           round(avg(mem_pct)::numeric, 2)::float8          AS mem,
           round(avg(mem_used_bytes))::float8               AS mem_used,
           max(mem_total_bytes)::float8                     AS mem_total,
           avg(rx_bps)                                      AS rx,
           avg(tx_bps)                                      AS tx,
           round(avg(latency_ms)::numeric, 1)::float8       AS latency,
           bool_or(up)                                      AS up
      FROM device_metrics
     WHERE device_id = ${deviceId}::uuid AND ts > now() - ${window}::interval
     GROUP BY 1 ORDER BY 1`;
}

export interface InterfaceMetricPoint {
  t: Date;
  rx: number | null;
  tx: number | null;
  in_errors: number | null;
  out_errors: number | null;
}

export function interfaceMetricSeries(deviceId: string, interfaceId: number, bucket: string, window: string) {
  return prisma.$queryRaw<InterfaceMetricPoint[]>`
    SELECT date_bin(${bucket}::interval, m.ts, 'epoch') AS t,
           avg(m.in_bps) AS rx, avg(m.out_bps) AS tx,
           max(m.in_errors)::float8 AS in_errors, max(m.out_errors)::float8 AS out_errors
      FROM interface_metrics m JOIN interfaces i ON i.id = m.interface_id
     WHERE i.device_id = ${deviceId}::uuid AND i.id = ${interfaceId} AND m.ts > now() - ${window}::interval
     GROUP BY 1 ORDER BY 1`;
}

export interface FleetPoint {
  t: Date;
  rx: number;
  tx: number;
  cpu: number | null;
  mem: number | null;
  up: number;
  down: number;
}

/** Fleet-wide: total throughput, average CPU / memory, devices up / down per bucket. */
export function fleetSeries(bucket: string, window: string) {
  return prisma.$queryRaw<FleetPoint[]>`
    WITH per_device AS (
      SELECT date_bin(${bucket}::interval, ts, 'epoch') AS t, device_id,
             avg(rx_bps) AS rx, avg(tx_bps) AS tx, avg(cpu_pct) AS cpu, avg(mem_pct) AS mem, bool_or(up) AS up
        FROM device_metrics
       WHERE ts > now() - ${window}::interval
       GROUP BY 1, 2)
    SELECT t,
           COALESCE(sum(rx), 0)                 AS rx,
           COALESCE(sum(tx), 0)                 AS tx,
           round(avg(cpu)::numeric, 2)::float8  AS cpu,
           round(avg(mem)::numeric, 2)::float8  AS mem,
           count(*) FILTER (WHERE up)::int      AS up,
           count(*) FILTER (WHERE NOT up)::int  AS down
      FROM per_device GROUP BY t ORDER BY t`;
}
