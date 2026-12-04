import { Router } from 'express';
import net from 'node:net';
import { z } from 'zod';
import { isNotFound, isUniqueViolation, prisma, type Prisma } from '../db/prisma.js';
import { deviceMetricSeries, interfaceMetricSeries } from '../db/timeseries.js';
import { requirePermission } from '../middleware/auth.js';
import { P } from '../rbac/permissions.js';
import { audit } from '../services/audit.js';
import { pollDevice } from '../services/poller.js';
import { badRequest, conflict, notFound, parse, uuidParam } from '../utils/http.js';
import { rangeSchema, RANGES } from './ranges.js';

const router = Router();

const DEVICE_TYPES = ['router', 'switch', 'firewall', 'server', 'access-point', 'printer', 'storage', 'unknown'] as const;

const deviceSelect = {
  id: true,
  ip: true,
  hostname: true,
  display_name: true,
  sys_name: true,
  vendor: true,
  device_type: true,
  mac_address: true,
  snmp_enabled: true,
  snmp_reachable: true,
  reach_method: true,
  status: true,
  uptime_seconds: true,
  cpu_pct: true,
  mem_pct: true,
  rx_bps: true,
  tx_bps: true,
  latency_ms: true,
  last_polled_at: true,
  last_seen_at: true,
  discovered_via: true,
  dns_name: true,
  location_id: true,
  location: { select: { name: true } },
  credential_id: true,
  credential: { select: { name: true } },
  sys_location: true,
  created_at: true,
} satisfies Prisma.DeviceSelect;

const deviceDetailSelect = {
  ...deviceSelect,
  sys_descr: true,
  sys_object_id: true,
  sys_contact: true,
} satisfies Prisma.DeviceSelect;

function toDeviceDto<T extends { location: { name: string } | null; credential: { name: string } | null }>({
  location,
  credential,
  ...d
}: T) {
  return { ...d, location_name: location?.name ?? null, credential_name: credential?.name ?? null };
}

async function getDeviceDto(id: string) {
  return toDeviceDto(await prisma.device.findUniqueOrThrow({ where: { id }, select: deviceSelect }));
}

/** Down devices first, then up, then unknown. */
const STATUS_RANK: Record<string, number> = { down: 0, up: 1 };
const statusRank = (status: string) => STATUS_RANK[status] ?? 2;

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
  const like = (field: 'hostname' | 'display_name' | 'vendor' | 'sys_descr' | 'mac_address' | 'dns_name') =>
    ({ [field]: { contains: q.search, mode: 'insensitive' } }) as Prisma.DeviceWhereInput;
  const devices = await prisma.device.findMany({
    where: {
      OR: q.search
        ? [{ ip: { contains: q.search } }, like('hostname'), like('display_name'), like('vendor'), like('sys_descr'), like('mac_address'), like('dns_name')]
        : undefined,
      status: q.status,
      device_type: q.type,
      location_id: q.locationId || undefined,
      snmp_enabled: q.managed ? q.managed === 'true' : undefined,
    },
    select: deviceSelect,
    orderBy: { ip: 'asc' },
  });
  // Stable sort keeps IP order within each status group
  devices.sort((a, b) => statusRank(a.status) - statusRank(b.status));
  res.json(devices.map(toDeviceDto));
});

router.get('/:id', requirePermission(P.DEVICES_READ), async (req, res) => {
  const { id } = parse(uuidParam, req.params);
  const device = await prisma.device.findUnique({
    where: { id },
    select: {
      ...deviceDetailSelect,
      interfaces: {
        select: {
          id: true,
          if_index: true,
          name: true,
          descr: true,
          alias: true,
          mac_address: true,
          speed_bps: true,
          admin_status: true,
          oper_status: true,
          in_bps: true,
          out_bps: true,
          updated_at: true,
        },
        orderBy: { if_index: 'asc' },
      },
    },
  });
  if (!device) throw notFound('Device');
  res.json(toDeviceDto(device));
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
    ({ id } = await prisma.device.create({
      data: {
        ip: b.ip,
        display_name: b.displayName ?? null,
        credential_id: b.credentialId ?? null,
        location_id: b.locationId ?? null,
        device_type: b.deviceType ?? 'unknown',
        snmp_enabled: !!b.credentialId,
        discovered_via: 'manual',
      },
      select: { id: true },
    }));
  } catch (e) {
    if (isUniqueViolation(e)) throw conflict('A device with that IP already exists');
    throw e;
  }
  await audit(req, 'device.create', 'device', id, b);
  const poll = b.credentialId ? await pollDevice(id).catch((e) => ({ up: false, error: (e as Error).message })) : null;
  res.status(201).json({ ...(await getDeviceDto(id)), poll });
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
  if (!Object.keys(b).length) throw badRequest('Nothing to update');
  const data: Prisma.DeviceUncheckedUpdateInput = {
    display_name: b.displayName,
    credential_id: b.credentialId,
    location_id: b.locationId,
    device_type: b.deviceType,
    // Assigning a credential turns SNMP polling on unless the caller says otherwise
    snmp_enabled: b.snmpEnabled ?? (b.credentialId ? true : undefined),
    updated_at: new Date(),
  };
  try {
    await prisma.device.update({ where: { id }, data, select: { id: true } });
  } catch (e) {
    if (isNotFound(e)) throw notFound('Device');
    throw e;
  }
  await audit(req, 'device.update', 'device', id, b);
  res.json(await getDeviceDto(id));
});

router.delete('/:id', requirePermission(P.DEVICES_DELETE), async (req, res) => {
  const { id } = parse(uuidParam, req.params);
  let ip: string;
  try {
    ip = await prisma.$transaction(async (tx) => {
      const d = await tx.device.delete({
        where: { id },
        select: { ip: true, display_name: true, hostname: true, sys_name: true },
      });
      const device_label = d.display_name ?? d.hostname ?? d.sys_name ?? null;
      await tx.discoveryIgnoredIp.upsert({
        where: { ip: d.ip },
        create: { ip: d.ip, reason: 'deleted', device_label, created_by: req.user!.id },
        update: { reason: 'deleted', device_label, created_by: req.user!.id },
      });
      return d.ip;
    });
  } catch (e) {
    if (isNotFound(e)) throw notFound('Device');
    throw e;
  }
  await audit(req, 'device.delete', 'device', id, { ip });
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
  res.json({ range, bucket: r.bucket, points: await deviceMetricSeries(id, r.bucket, r.window) });
});

router.get('/:id/interfaces/:ifId/metrics', requirePermission(P.METRICS_READ), async (req, res) => {
  const { id, ifId } = parse(z.object({ id: z.uuid(), ifId: z.coerce.number().int() }), req.params);
  const { range } = parse(rangeSchema, req.query);
  const r = RANGES[range];
  res.json({ range, bucket: r.bucket, points: await interfaceMetricSeries(id, ifId, r.bucket, r.window) });
});

export default router;
