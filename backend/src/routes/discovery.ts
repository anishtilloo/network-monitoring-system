import { Router } from 'express';
import net from 'node:net';
import { z } from 'zod';
import { config } from '../config.js';
import { query } from '../db/pool.js';
import { requirePermission } from '../middleware/auth.js';
import { P } from '../rbac/permissions.js';
import { audit } from '../services/audit.js';
import { getCredential, tryDecryptSecret, UNREADABLE_HINT } from '../services/credentials.js';
import { cancelJob, isJobActive, runDiscoveryJob } from '../services/discovery.js';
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
  const { rows } = await query(
    `SELECT c.*, (SELECT count(*)::int FROM devices d WHERE d.credential_id = c.id) AS device_count
       FROM snmp_credentials c ORDER BY c.name`,
  );
  res.json(rows.map(maskRow));
});

router.post('/credentials', requirePermission(P.CREDENTIALS_MANAGE), async (req, res) => {
  const c = parse(credSchema, req.body);
  try {
    const { rows } = await query(
      'INSERT INTO snmp_credentials(name, version, port, secret_enc) VALUES ($1,$2,$3,$4) RETURNING *',
      [c.name, c.version, c.port, encryptJson(secretOf(c))],
    );
    await audit(req, 'credential.create', 'snmp_credential', rows[0].id, { name: c.name, version: c.version });
    res.status(201).json(maskRow(rows[0]));
  } catch (e: any) {
    if (e.code === '23505') throw conflict('A profile with that name already exists');
    throw e;
  }
});

router.put('/credentials/:id', requirePermission(P.CREDENTIALS_MANAGE), async (req, res) => {
  const { id } = parse(intParam, req.params);
  const c = parse(credSchema, req.body);
  const { rows } = await query(
    'UPDATE snmp_credentials SET name=$2, version=$3, port=$4, secret_enc=$5 WHERE id=$1 RETURNING *',
    [id, c.name, c.version, c.port, encryptJson(secretOf(c))],
  );
  if (!rows[0]) throw notFound('Credential profile');
  await audit(req, 'credential.update', 'snmp_credential', id, { name: c.name, version: c.version });
  res.json(maskRow(rows[0]));
});

router.delete('/credentials/:id', requirePermission(P.CREDENTIALS_MANAGE), async (req, res) => {
  const { id } = parse(intParam, req.params);
  const { rowCount } = await query('DELETE FROM snmp_credentials WHERE id=$1', [id]);
  if (!rowCount) throw notFound('Credential profile');
  await audit(req, 'credential.delete', 'snmp_credential', id);
  res.status(204).end();
});

/** Quick connectivity test of one profile against one IP. */
router.post('/credentials/:id/test', requirePermission(P.DISCOVERY_RUN), async (req, res) => {
  const { id } = parse(intParam, req.params);
  const { ip } = parse(z.object({ ip: z.string().refine((v) => net.isIPv4(v), 'Must be an IPv4 address') }), req.body);
  const exists = await query('SELECT 1 FROM snmp_credentials WHERE id=$1', [id]);
  if (!exists.rowCount) throw notFound('Credential profile');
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

router.get('/jobs', requirePermission(P.DISCOVERY_READ), async (_req, res) => {
  const { rows } = await query(
    `SELECT j.*, u.email AS created_by_email FROM discovery_jobs j
       LEFT JOIN users u ON u.id = j.created_by ORDER BY j.created_at DESC LIMIT 50`,
  );
  res.json(rows);
});

router.get('/jobs/:id', requirePermission(P.DISCOVERY_READ), async (req, res) => {
  const { id } = parse(uuidParam, req.params);
  const { rows } = await query('SELECT * FROM discovery_jobs WHERE id=$1', [id]);
  if (!rows[0]) throw notFound('Discovery job');
  const results = await query(
    `SELECT r.id, host(r.ip) AS ip, r.device_id, r.responded, r.is_new, r.source, r.sys_name, r.sys_descr,
            d.device_type, d.vendor
       FROM discovery_results r LEFT JOIN devices d ON d.id = r.device_id
      WHERE r.job_id=$1 ORDER BY r.ip`,
    [id],
  );
  res.json({ ...rows[0], results: results.rows });
});

router.post('/jobs', requirePermission(P.DISCOVERY_RUN), async (req, res) => {
  const b = parse(
    z.object({
      targets: z.array(z.string().min(1)).min(1).max(32),
      credentialIds: z.array(z.number().int()).min(1),
      harvestArp: z.boolean().default(true),
      pingSweep: z.boolean().default(true),
    }),
    req.body,
  );
  let hosts: number;
  try {
    hosts = expandTargets(b.targets, config.DISCOVERY_MAX_HOSTS).length;
  } catch (e) {
    throw badRequest((e as Error).message);
  }
  if (!hosts) throw badRequest('No hosts to scan');

  const running = await query<{ n: number }>(`SELECT count(*)::int AS n FROM discovery_jobs WHERE status IN ('queued','running')`);
  if (running.rows[0].n >= 2) throw conflict('Two discovery scans are already running; wait for one to finish');

  const { rows } = await query(
    `INSERT INTO discovery_jobs(targets, credential_ids, harvest_arp, ping_sweep, total_hosts, created_by)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
    [b.targets, b.credentialIds, b.harvestArp, b.pingSweep, hosts, req.user!.id],
  );
  await audit(req, 'discovery.start', 'discovery_job', rows[0].id, b);
  // Fire and forget; progress is persisted on the job row
  void runDiscoveryJob(rows[0].id).catch((err) => logger.error({ err }, 'discovery crashed'));
  res.status(202).json(rows[0]);
});

router.post('/jobs/:id/cancel', requirePermission(P.DISCOVERY_RUN), async (req, res) => {
  const { id } = parse(uuidParam, req.params);
  if (!isJobActive(id)) throw badRequest('Job is not running');
  cancelJob(id);
  await audit(req, 'discovery.cancel', 'discovery_job', id);
  res.status(202).json({ ok: true });
});

export default router;
