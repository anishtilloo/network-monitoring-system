import { Router } from 'express';
import { z } from 'zod';
import { isNotFound, isUniqueViolation, prisma } from '../db/prisma.js';
import { requirePermission } from '../middleware/auth.js';
import { P } from '../rbac/permissions.js';
import { audit } from '../services/audit.js';
import { conflict, intParam, notFound, parse } from '../utils/http.js';
import { round } from '../utils/math.js';

const router = Router();

/** Locations with device health roll-up, used by the map. */
router.get('/', requirePermission(P.LOCATIONS_READ), async (_req, res) => {
  const located = { location_id: { not: null } };
  const [locations, stats, byStatus] = await Promise.all([
    prisma.location.findMany({ orderBy: { name: 'asc' } }),
    prisma.device.groupBy({
      by: ['location_id'],
      where: located,
      _count: { _all: true },
      _avg: { cpu_pct: true, mem_pct: true },
      _sum: { rx_bps: true, tx_bps: true },
    }),
    prisma.device.groupBy({
      by: ['location_id', 'status'],
      where: { ...located, status: { in: ['up', 'down'] } },
      _count: { _all: true },
    }),
  ]);
  const statsBy = new Map(stats.map((s) => [s.location_id, s]));
  const countOf = (locationId: number, status: string) =>
    byStatus.find((s) => s.location_id === locationId && s.status === status)?._count._all ?? 0;

  res.json(
    locations.map((l) => {
      const s = statsBy.get(l.id);
      return {
        ...l,
        device_count: s?._count._all ?? 0,
        up_count: countOf(l.id, 'up'),
        down_count: countOf(l.id, 'down'),
        avg_cpu: round(s?._avg.cpu_pct, 1),
        avg_mem: round(s?._avg.mem_pct, 1),
        rx_bps: s?._sum.rx_bps ?? 0,
        tx_bps: s?._sum.tx_bps ?? 0,
      };
    }),
  );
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
    const location = await prisma.location.create({
      data: { name: b.name, address: b.address, latitude: b.latitude ?? null, longitude: b.longitude ?? null },
    });
    await audit(req, 'location.create', 'location', location.id, b);
    res.status(201).json(location);
  } catch (e) {
    if (isUniqueViolation(e)) throw conflict('A location with that name already exists');
    throw e;
  }
});

router.patch('/:id', requirePermission(P.LOCATIONS_WRITE), async (req, res) => {
  const { id } = parse(intParam, req.params);
  const b = parse(body.partial(), req.body);
  // Coordinates are set together: sending either one updates both
  const coords = 'latitude' in b || 'longitude' in b ? { latitude: b.latitude ?? null, longitude: b.longitude ?? null } : {};
  try {
    const location = await prisma.location.update({
      where: { id },
      data: { name: b.name, address: b.address, ...coords },
    });
    await audit(req, 'location.update', 'location', id, b);
    res.json(location);
  } catch (e) {
    if (isNotFound(e)) throw notFound('Location');
    if (isUniqueViolation(e)) throw conflict('A location with that name already exists');
    throw e;
  }
});

router.delete('/:id', requirePermission(P.LOCATIONS_WRITE), async (req, res) => {
  const { id } = parse(intParam, req.params);
  const { count } = await prisma.location.deleteMany({ where: { id } });
  if (!count) throw notFound('Location');
  await audit(req, 'location.delete', 'location', id);
  res.status(204).end();
});

export default router;
