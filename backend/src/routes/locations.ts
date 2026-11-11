import { Router } from 'express';
import { z } from 'zod';
import { query } from '../db/pool.js';
import { requirePermission } from '../middleware/auth.js';
import { P } from '../rbac/permissions.js';
import { audit } from '../services/audit.js';
import { conflict, intParam, notFound, parse } from '../utils/http.js';

const router = Router();

/** Locations with device health roll-up, used by the map. */
router.get('/', requirePermission(P.LOCATIONS_READ), async (_req, res) => {
  const { rows } = await query(`
    SELECT l.id, l.name, l.address, l.latitude, l.longitude, l.created_at,
           count(d.id)::int                                   AS device_count,
           count(d.id) FILTER (WHERE d.status = 'up')::int    AS up_count,
           count(d.id) FILTER (WHERE d.status = 'down')::int  AS down_count,
           round(avg(d.cpu_pct)::numeric, 1)                  AS avg_cpu,
           round(avg(d.mem_pct)::numeric, 1)                  AS avg_mem,
           COALESCE(sum(d.rx_bps), 0)                         AS rx_bps,
           COALESCE(sum(d.tx_bps), 0)                         AS tx_bps
      FROM locations l
      LEFT JOIN devices d ON d.location_id = l.id
     GROUP BY l.id
     ORDER BY l.name`);
  res.json(rows);
});

const body = z.object({
  name: z.string().min(1).max(120),
  address: z.string().max(300).default(''),
  latitude: z.number().min(-90).max(90).nullable().optional(),
  longitude: z.number().min(-180).max(180).nullable().optional(),
});

router.post('/', requirePermission(P.LOCATIONS_WRITE), async (req, res) => {
  const b = parse(body, req.body);
  try {
    const { rows } = await query(
      'INSERT INTO locations(name, address, latitude, longitude) VALUES ($1,$2,$3,$4) RETURNING *',
      [b.name, b.address, b.latitude ?? null, b.longitude ?? null],
    );
    await audit(req, 'location.create', 'location', rows[0].id, b);
    res.status(201).json(rows[0]);
  } catch (e: any) {
    if (e.code === '23505') throw conflict('A location with that name already exists');
    throw e;
  }
});

router.patch('/:id', requirePermission(P.LOCATIONS_WRITE), async (req, res) => {
  const { id } = parse(intParam, req.params);
  const b = parse(body.partial(), req.body);
  const { rows } = await query(
    `UPDATE locations SET
        name = COALESCE($1, name),
        address = COALESCE($2, address),
        latitude = CASE WHEN $5 THEN $3 ELSE latitude END,
        longitude = CASE WHEN $5 THEN $4 ELSE longitude END
      WHERE id = $6 RETURNING *`,
    [b.name ?? null, b.address ?? null, b.latitude ?? null, b.longitude ?? null, 'latitude' in b || 'longitude' in b, id],
  );
  if (!rows[0]) throw notFound('Location');
  await audit(req, 'location.update', 'location', id, b);
  res.json(rows[0]);
});

router.delete('/:id', requirePermission(P.LOCATIONS_WRITE), async (req, res) => {
  const { id } = parse(intParam, req.params);
  const { rowCount } = await query('DELETE FROM locations WHERE id=$1', [id]);
  if (!rowCount) throw notFound('Location');
  await audit(req, 'location.delete', 'location', id);
  res.status(204).end();
});

export default router;
