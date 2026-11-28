import { Router } from 'express';
import net from 'node:net';
import { z } from 'zod';
import { query } from '../db/pool.js';
import { requirePermission } from '../middleware/auth.js';
import { P } from '../rbac/permissions.js';
import { audit } from '../services/audit.js';
import { pollDevice } from '../services/poller.js';
import { badRequest, conflict, notFound, parse, uuidParam } from '../utils/http.js';
import { rangeSchema, RANGES } from './ranges.js';

const router = Router();

const DEVICE_TYPES = ['router', 'switch', 'firewall', 'server', 'access-point', 'printer', 'storage', 'unknown'] as const;

const LIST_SELECT = `
  SELECT d.id, host(d.ip) AS ip, d.hostname, d.display_name, d.sys_name, d.vendor, d.device_type, d.mac_address,
         d.snmp_enabled, d.snmp_reachable, d.reach_method, d.status, d.uptime_seconds, d.cpu_pct, d.mem_pct, d.rx_bps, d.tx_bps, d.latency_ms,
         d.last_polled_at, d.last_seen_at, d.discovered_via, d.location_id, l.name AS location_name,
         d.credential_id, c.name AS credential_name, d.sys_location, d.created_at
    FROM devices d
    LEFT JOIN locations l ON l.id = d.location_id
    LEFT JOIN snmp_credentials c ON c.id = d.credential_id`;

router.get('/', requirePermission(P.DEVICES_READ), async (req, res) => {
  const q = parse(
    z.object({
      search: z.string().optional(),
      status: z.enum(['up', 'down', 'unknown']).optional(),
      type: z.enum(DEVICE_TYPES).optional(),
      locationId: z.coerce.number().int().optional(),
      managed: z.enum(['true', 'false']).optional(),
    }),
    req.query,
  );
  const where: string[] = [];
  const params: unknown[] = [];
  const add = (sql: string, v: unknown) => {
    params.push(v);
    where.push(sql.replace('?', `$${params.length}`));
  };
  if (q.search) {
    params.push(`%${q.search}%`);
    const n = `$${params.length}`;
    where.push(
      `(host(d.ip) LIKE ${n} OR d.hostname ILIKE ${n} OR d.display_name ILIKE ${n} OR d.vendor ILIKE ${n} OR d.sys_descr ILIKE ${n} OR d.mac_address ILIKE ${n})`,
    );
  }
  if (q.status) add('d.status = ?', q.status);
  if (q.type) add('d.device_type = ?', q.type);
  if (q.locationId) add('d.location_id = ?', q.locationId);
  if (q.managed) add('d.snmp_enabled = ?', q.managed === 'true');
  const { rows } = await query(
    `${LIST_SELECT} ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
     ORDER BY CASE d.status WHEN 'down' THEN 0 WHEN 'up' THEN 1 ELSE 2 END, d.ip`,
    params,
  );
  res.json(rows);
});

router.get('/:id', requirePermission(P.DEVICES_READ), async (req, res) => {
  const { id } = parse(uuidParam, req.params);
  const { rows } = await query(
    `${LIST_SELECT.replace('d.sys_location,', 'd.sys_location, d.sys_descr, d.sys_object_id, d.sys_contact,')} WHERE d.id = $1`,
    [id],
  );
  if (!rows[0]) throw notFound('Device');
  const ifaces = await query(
    `SELECT id, if_index, name, descr, alias, mac_address, speed_bps, admin_status, oper_status, in_bps, out_bps, updated_at
       FROM interfaces WHERE device_id=$1 ORDER BY if_index`,
    [id],
  );
  res.json({ ...rows[0], interfaces: ifaces.rows });
});

const createSchema = z.object({
  ip: z.string().refine((v) => net.isIPv4(v), 'Must be an IPv4 address'),
  displayName: z.string().max(120).optional(),
  credentialId: z.number().int().nullable().optional(),
  locationId: z.number().int().nullable().optional(),
  deviceType: z.enum(DEVICE_TYPES).optional(),
});

router.post('/', requirePermission(P.DEVICES_WRITE), async (req, res) => {
  const b = parse(createSchema, req.body);
  let id: string;
  try {
    const { rows } = await query<{ id: string }>(
      `INSERT INTO devices(ip, display_name, credential_id, location_id, device_type, snmp_enabled, discovered_via)
       VALUES ($1,$2,$3,$4,COALESCE($5,'unknown'),$6,'manual') RETURNING id`,
      [b.ip, b.displayName ?? null, b.credentialId ?? null, b.locationId ?? null, b.deviceType ?? null, !!b.credentialId],
    );
    id = rows[0].id;
  } catch (e: any) {
    if (e.code === '23505') throw conflict('A device with that IP already exists');
    throw e;
  }
  await audit(req, 'device.create', 'device', id, b);
  const poll = b.credentialId ? await pollDevice(id).catch((e) => ({ up: false, error: (e as Error).message })) : null;
  const { rows } = await query(`${LIST_SELECT} WHERE d.id=$1`, [id]);
  res.status(201).json({ ...rows[0], poll });
});

router.patch('/:id', requirePermission(P.DEVICES_WRITE), async (req, res) => {
  const { id } = parse(uuidParam, req.params);
  const b = parse(
    z.object({
      displayName: z.string().max(120).nullable().optional(),
      credentialId: z.number().int().nullable().optional(),
      locationId: z.number().int().nullable().optional(),
      deviceType: z.enum(DEVICE_TYPES).optional(),
      snmpEnabled: z.boolean().optional(),
    }),
    req.body,
  );
  const sets: string[] = [];
  const params: unknown[] = [id];
  const map: Record<string, string> = {
    displayName: 'display_name',
    credentialId: 'credential_id',
    locationId: 'location_id',
    deviceType: 'device_type',
    snmpEnabled: 'snmp_enabled',
  };
  for (const [k, col] of Object.entries(map)) {
    if (k in b) {
      params.push((b as any)[k]);
      sets.push(`${col}=$${params.length}`);
    }
  }
  if (!sets.length) throw badRequest('Nothing to update');
  if (b.credentialId && !('snmpEnabled' in b)) sets.push('snmp_enabled=TRUE');
  const { rowCount } = await query(`UPDATE devices SET ${sets.join(', ')}, updated_at=now() WHERE id=$1`, params);
  if (!rowCount) throw notFound('Device');
  await audit(req, 'device.update', 'device', id, b);
  const { rows } = await query(`${LIST_SELECT} WHERE d.id=$1`, [id]);
  res.json(rows[0]);
});

router.delete('/:id', requirePermission(P.DEVICES_DELETE), async (req, res) => {
  const { id } = parse(uuidParam, req.params);
  const { rows } = await query<{ ip: string }>('DELETE FROM devices WHERE id=$1 RETURNING host(ip) AS ip', [id]);
  if (!rows[0]) throw notFound('Device');
  await audit(req, 'device.delete', 'device', id, { ip: rows[0].ip });
  res.status(204).end();
});

router.post('/:id/poll', requirePermission(P.DEVICES_WRITE), async (req, res) => {
  const { id } = parse(uuidParam, req.params);
  const result = await pollDevice(id);
  if (result.error === 'not found') throw notFound('Device');
  res.json(result);
});

/** Bucketed CPU / memory / throughput / latency history for one device. */
router.get('/:id/metrics', requirePermission(P.METRICS_READ), async (req, res) => {
  const { id } = parse(uuidParam, req.params);
  const { range } = parse(rangeSchema, req.query);
  const r = RANGES[range];
  const { rows } = await query(
    `SELECT date_bin($2::interval, ts, 'epoch') AS t,
            round(avg(cpu_pct)::numeric, 2)  AS cpu,
            round(avg(mem_pct)::numeric, 2)  AS mem,
            avg(mem_used_bytes)::bigint      AS mem_used,
            max(mem_total_bytes)             AS mem_total,
            avg(rx_bps)                      AS rx,
            avg(tx_bps)                      AS tx,
            round(avg(latency_ms)::numeric, 1) AS latency,
            bool_or(up)                      AS up
       FROM device_metrics
      WHERE device_id = $1 AND ts > now() - $3::interval
      GROUP BY 1 ORDER BY 1`,
    [id, r.bucket, r.window],
  );
  res.json({ range, bucket: r.bucket, points: rows });
});

router.get('/:id/interfaces/:ifId/metrics', requirePermission(P.METRICS_READ), async (req, res) => {
  const { id, ifId } = parse(z.object({ id: z.uuid(), ifId: z.coerce.number().int() }), req.params);
  const { range } = parse(rangeSchema, req.query);
  const r = RANGES[range];
  const { rows } = await query(
    `SELECT date_bin($3::interval, m.ts, 'epoch') AS t, avg(m.in_bps) AS rx, avg(m.out_bps) AS tx,
            max(m.in_errors) AS in_errors, max(m.out_errors) AS out_errors
       FROM interface_metrics m JOIN interfaces i ON i.id = m.interface_id
      WHERE i.device_id = $1 AND i.id = $2 AND m.ts > now() - $4::interval
      GROUP BY 1 ORDER BY 1`,
    [id, ifId, r.bucket, r.window],
  );
  res.json({ range, bucket: r.bucket, points: rows });
});

export default router;
