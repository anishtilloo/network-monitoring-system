import { Router } from 'express';
import net from 'node:net';
import { z } from 'zod';
import { config } from '../config.js';
import { isNotFound, isUniqueViolation, prisma } from '../db/prisma.js';
import { requirePermission } from '../middleware/auth.js';
import { P } from '../rbac/permissions.js';
import { audit } from '../services/audit.js';
import { getCredential, tryDecryptSecret, UNREADABLE_HINT } from '../services/credentials.js';
import { cancelJob, isJobActive, runDiscoveryJob } from '../services/discovery.js';
import { cancelBackground, getSchedulerState, refreshSchedulerSettings, triggerNow } from '../services/discovery-engine/scheduler.js';
import { getSettings, resolveCredentials, saveSettings, settingsSchema, settingsWarnings, toApi, validateSettings } from '../services/discovery-engine/settings.js';
import { readSystem } from '../services/poller.js';
import { SnmpSession, isTimeout, type SnmpSecret } from '../services/snmp/client.js';
import { expandTargets } from '../utils/cidr.js';
import { encryptJson } from '../utils/crypto.js';
import { badRequest, conflict, intParam, notFound, parse, uuidParam } from '../utils/http.js';
import { logger } from '../utils/logger.js';

const router = Router();

// ---------------- SNMP credential profiles ----------------

const v12 = z.object({
  name: z.string().min(1).max(80),
  version: z.enum(['1', '2c']),
  port: z.number().int().min(1).max(65535).default(161),
  community: z.string().min(1).max(128),
});
const v3 = z.object({
  name: z.string().min(1).max(80),
  version: z.literal('3'),
  port: z.number().int().min(1).max(65535).default(161),
  username: z.string().min(1).max(64),
  level: z.enum(['noAuthNoPriv', 'authNoPriv', 'authPriv']),
  authProtocol: z.enum(['md5', 'sha', 'sha256', 'sha512']).optional(),
  authKey: z.string().min(8).optional(),
  privProtocol: z.enum(['des', 'aes', 'aes256b', 'aes256r']).optional(),
  privKey: z.string().min(8).optional(),
});
const credSchema = z.discriminatedUnion('version', [v12, v3]).superRefine((c, ctx) => {
  if (c.version === '3' && c.level !== 'noAuthNoPriv' && (!c.authProtocol || !c.authKey))
    ctx.addIssue({ code: 'custom', path: ['authKey'], message: 'Auth protocol and key are required for this level' });
  if (c.version === '3' && c.level === 'authPriv' && (!c.privProtocol || !c.privKey))
    ctx.addIssue({ code: 'custom', path: ['privKey'], message: 'Privacy protocol and key are required for authPriv' });
});

function secretOf(c: z.infer<typeof credSchema>): SnmpSecret {
  if (c.version === '3') {
    const { username, level, authProtocol, authKey, privProtocol, privKey } = c;
    return { username, level, authProtocol, authKey, privProtocol, privKey };
  }
  return { community: c.community };
}

/** Never return secrets; show a masked summary instead. */
function maskRow(r: { id: number; name: string; version: string; port: number; secret_enc: string; created_at: Date; device_count?: number }) {
  const s = tryDecryptSecret(r.secret_enc);
  if (!s) {
    return { id: r.id, name: r.name, version: r.version, port: r.port, unreadable: true,
      summary: 'Cannot decrypt — saved with a different encryption key. Edit and re-enter the secret.',
      device_count: r.device_count ?? 0, created_at: r.created_at };
  }
  const summary =
    'community' in s
      ? `community ${s.community.slice(0, 2)}${'•'.repeat(Math.max(3, s.community.length - 2))}`
      : `user ${s.username} · ${s.level}${s.authProtocol ? ' · ' + s.authProtocol.toUpperCase() : ''}${s.privProtocol ? '/' + s.privProtocol.toUpperCase() : ''}`;
  return { id: r.id, name: r.name, version: r.version, port: r.port, unreadable: false, summary, device_count: r.device_count ?? 0, created_at: r.created_at };
}

router.get('/credentials', requirePermission(P.DISCOVERY_READ), async (_req, res) => {
  const creds = await prisma.snmpCredential.findMany({
    include: { _count: { select: { devices: true } } },
    orderBy: { name: 'asc' },
  });
  res.json(creds.map(({ _count, ...c }) => maskRow({ ...c, device_count: _count.devices })));
});

router.post('/credentials', requirePermission(P.CREDENTIALS_MANAGE), async (req, res) => {
  const c = parse(credSchema, req.body);
  try {
    const row = await prisma.snmpCredential.create({
      data: { name: c.name, version: c.version, port: c.port, secret_enc: encryptJson(secretOf(c)) },
    });
    await audit(req, 'credential.create', 'snmp_credential', row.id, { name: c.name, version: c.version });
    res.status(201).json(maskRow(row));
  } catch (e) {
    if (isUniqueViolation(e)) throw conflict('A profile with that name already exists');
    throw e;
  }
});

router.put('/credentials/:id', requirePermission(P.CREDENTIALS_MANAGE), async (req, res) => {
  const { id } = parse(intParam, req.params);
  const c = parse(credSchema, req.body);
  let row;
  try {
    row = await prisma.snmpCredential.update({
      where: { id },
      data: { name: c.name, version: c.version, port: c.port, secret_enc: encryptJson(secretOf(c)) },
      include: { _count: { select: { devices: true } } },
    });
  } catch (e) {
    if (isNotFound(e)) throw notFound('Credential profile');
    if (isUniqueViolation(e)) throw conflict('A profile with that name already exists');
    throw e;
  }
  await audit(req, 'credential.update', 'snmp_credential', id, { name: c.name, version: c.version });
  const { _count, ...updated } = row;
  res.json(maskRow({ ...updated, device_count: _count.devices }));
});

router.delete('/credentials/:id', requirePermission(P.CREDENTIALS_MANAGE), async (req, res) => {
  const { id } = parse(intParam, req.params);
  const { count } = await prisma.snmpCredential.deleteMany({ where: { id } });
  if (!count) throw notFound('Credential profile');
  await audit(req, 'credential.delete', 'snmp_credential', id);
  res.status(204).end();
});

/** Quick connectivity test of one profile against one IP. */
router.post('/credentials/:id/test', requirePermission(P.DISCOVERY_RUN), async (req, res) => {
  const { id } = parse(intParam, req.params);
  const { ip } = parse(z.object({ ip: z.string().refine((v) => net.isIPv4(v), 'Must be an IPv4 address') }), req.body);
  if (!(await prisma.snmpCredential.count({ where: { id } }))) throw notFound('Credential profile');
  const cred = await getCredential(id);
  if (!cred) return res.json({ ok: false, error: `This profile ${UNREADABLE_HINT}` });
  const s = new SnmpSession(ip, cred);
  const t0 = performance.now();
  try {
    const sys = await readSystem(s);
    res.json({ ok: true, latencyMs: Math.round(performance.now() - t0), ...sys });
  } catch (err) {
    res.json({ ok: false, error: isTimeout(err) ? 'No response (timeout) — check IP, port, community/user and ACLs' : (err as Error).message });
  } finally {
    s.close();
  }
});

// ---------------- Discovery jobs ----------------

const jobsQuery = z.object({ trigger: z.enum(['manual', 'passive', 'active']).optional() });

router.get('/jobs', requirePermission(P.DISCOVERY_READ), async (req, res) => {
  const { trigger } = parse(jobsQuery, req.query);
  const jobs = await prisma.discoveryJob.findMany({
    where: trigger ? { trigger } : undefined,
    include: { creator: { select: { email: true } } },
    orderBy: { created_at: 'desc' },
    take: 50,
  });
  res.json(jobs.map(({ creator, ...j }) => ({ ...j, created_by_email: creator?.email ?? null })));
});

router.get('/jobs/:id', requirePermission(P.DISCOVERY_READ), async (req, res) => {
  const { id } = parse(uuidParam, req.params);
  const job = await prisma.discoveryJob.findUnique({
    where: { id },
    include: {
      results: {
        select: {
          id: true,
          ip: true,
          device_id: true,
          responded: true,
          is_new: true,
          source: true,
          sys_name: true,
          sys_descr: true,
          device: { select: { device_type: true, vendor: true } },
        },
        orderBy: { ip: 'asc' },
      },
    },
  });
  if (!job) throw notFound('Discovery job');
  res.json({
    ...job,
    results: job.results.map(({ device, ...r }) => ({
      ...r,
      device_type: device?.device_type ?? null,
      vendor: device?.vendor ?? null,
    })),
  });
});

router.post('/jobs', requirePermission(P.DISCOVERY_RUN), async (req, res) => {
  const b = parse(
    z.object({
      targets: z.array(z.string().min(1)).max(32).default([]),
      seeds: z.array(z.string().refine((v) => net.isIPv4(v), 'Each seed must be an IPv4 address')).max(32).default([]),
      maxHops: z.number().int().min(0).max(5).default(3),
      credentialIds: z.array(z.number().int()).min(1),
      harvestArp: z.boolean().default(true),
      pingSweep: z.boolean().default(true),
    }).refine((v) => v.targets.length > 0 || v.seeds.length > 0, { message: 'Enter at least one target or seed device', path: ['targets'] }),
    req.body,
  );
  let hosts: number;
  try {
    hosts = new Set([...expandTargets(b.targets, config.DISCOVERY_MAX_HOSTS), ...b.seeds]).size;
  } catch (e) {
    throw badRequest((e as Error).message);
  }
  if (!hosts) throw badRequest('No hosts to scan');

  const running = await prisma.discoveryJob.count({ where: { status: { in: ['queued', 'running'] }, trigger: 'manual' } });
  if (running >= 2) throw conflict('Two discovery scans are already running; wait for one to finish');

  const job = await prisma.discoveryJob.create({
    data: {
      targets: b.targets,
      seeds: b.seeds,
      max_hops: b.maxHops,
      trigger: 'manual',
      credential_ids: b.credentialIds,
      harvest_arp: b.harvestArp,
      ping_sweep: b.pingSweep,
      total_hosts: hosts,
      created_by: req.user!.id,
    },
  });
  await audit(req, 'discovery.start', 'discovery_job', job.id, b);
  // Fire and forget; progress is persisted on the job row
  void runDiscoveryJob(job.id).catch((err) => logger.error({ err }, 'discovery crashed'));
  res.status(202).json(job);
});

router.post('/jobs/:id/cancel', requirePermission(P.DISCOVERY_RUN), async (req, res) => {
  const { id } = parse(uuidParam, req.params);
  // Manual jobs first, then a passive/active background run (R17)
  if (isJobActive(id)) cancelJob(id);
  else if (!cancelBackground(id)) throw badRequest('Job is not running');
  await audit(req, 'discovery.cancel', 'discovery_job', id);
  res.status(202).json({ ok: true });
});

// ---------------- Automatic discovery settings ----------------

router.get('/settings', requirePermission(P.DISCOVERY_READ), async (_req, res) => {
  const row = await getSettings();
  refreshSchedulerSettings(row);
  const { creds } = await resolveCredentials(row.credential_ids);
  const api = toApi(row);
  res.json({ ...api, ...getSchedulerState(), readableCredentialCount: creds.length, warnings: settingsWarnings(api) });
});

router.put('/settings', requirePermission(P.DISCOVERY_CONFIGURE), async (req, res) => {
  const body = parse(settingsSchema, req.body);
  const { creds } = await resolveCredentials(body.credentialIds);
  const errors = validateSettings(body, creds.length);
  if (errors.length) throw badRequest('Invalid discovery settings', errors);
  const row = await saveSettings(body, req.user!.id);
  refreshSchedulerSettings(row);
  await audit(req, 'discovery.settings', 'discovery_settings', '1', body);
  const api = toApi(row);
  res.json({ ...api, ...getSchedulerState(), readableCredentialCount: creds.length, warnings: settingsWarnings(api) });
});

/** "Run now" for a background kind; works whether or not that loop is switched on. */
router.post('/settings/run', requirePermission(P.DISCOVERY_RUN), async (req, res) => {
  const { kind } = parse(z.object({ kind: z.enum(['passive', 'active']) }), req.body);
  const row = await getSettings();
  if (!row.allowed_subnets.length) throw badRequest('Add at least one allowed subnet before running automatic discovery');
  if (!triggerNow(kind)) throw conflict(`A ${kind} run is already in progress`);
  await audit(req, 'discovery.run', 'discovery_settings', '1', { kind });
  res.status(202).json({ ok: true, kind, ...getSchedulerState() });
});

// ---------------- Ignored IPs ----------------

router.get('/ignored', requirePermission(P.DISCOVERY_READ), async (_req, res) => {
  const rows = await prisma.discoveryIgnoredIp.findMany({ orderBy: { created_at: 'desc' } });
  res.json(rows);
});

router.post('/ignored', requirePermission(P.DISCOVERY_CONFIGURE), async (req, res) => {
  const b = parse(
    z.object({
      ip: z.string().refine((v) => net.isIPv4(v), 'Must be an IPv4 address'),
      reason: z.string().trim().min(1).max(40).default('manual'),
    }),
    req.body,
  );
  const row = await prisma.discoveryIgnoredIp.upsert({
    where: { ip: b.ip },
    create: { ip: b.ip, reason: b.reason, created_by: req.user!.id },
    update: { reason: b.reason },
  });
  await audit(req, 'discovery.ignore', 'discovery_ignored_ip', b.ip, b);
  res.status(201).json(row);
});

router.delete('/ignored/:ip', requirePermission(P.DISCOVERY_CONFIGURE), async (req, res) => {
  const { ip } = parse(z.object({ ip: z.string().refine((v) => net.isIPv4(v), 'Must be an IPv4 address') }), req.params);
  const { count } = await prisma.discoveryIgnoredIp.deleteMany({ where: { ip } });
  if (!count) throw notFound('Ignored IP');
  await audit(req, 'discovery.unignore', 'discovery_ignored_ip', ip);
  res.status(204).end();
});

export default router;
