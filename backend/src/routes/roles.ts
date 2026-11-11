import { Router } from 'express';
import { z } from 'zod';
import { query, withTransaction } from '../db/pool.js';
import { requirePermission } from '../middleware/auth.js';
import { P, PERMISSION_CATALOG } from '../rbac/permissions.js';
import { audit } from '../services/audit.js';
import { badRequest, conflict, intParam, notFound, parse } from '../utils/http.js';

const router = Router();

const ROLE_SELECT = `
  SELECT r.id, r.name, r.description, r.is_system, r.created_at,
         COALESCE(array_agg(rp.permission_key ORDER BY rp.permission_key) FILTER (WHERE rp.permission_key IS NOT NULL), '{}') AS permissions,
         (SELECT count(*)::int FROM user_roles ur WHERE ur.role_id = r.id) AS user_count
    FROM roles r
    LEFT JOIN role_permissions rp ON rp.role_id = r.id`;

router.get('/permissions', requirePermission(P.ROLES_READ), (_req, res) => {
  res.json(PERMISSION_CATALOG);
});

router.get('/', requirePermission(P.ROLES_READ), async (_req, res) => {
  const { rows } = await query(`${ROLE_SELECT} GROUP BY r.id ORDER BY r.is_system DESC, r.name`);
  res.json(rows);
});

const validKeys = new Set<string>(PERMISSION_CATALOG.map((p) => p.key));
const permissionsSchema = z.array(z.string()).refine((arr) => arr.every((k) => validKeys.has(k)), 'Unknown permission');

router.post('/', requirePermission(P.ROLES_WRITE), async (req, res) => {
  const body = parse(
    z.object({ name: z.string().min(2).max(60), description: z.string().max(300).default(''), permissions: permissionsSchema }),
    req.body,
  );
  const id = await withTransaction(async (c) => {
    if ((await c.query('SELECT 1 FROM roles WHERE lower(name)=lower($1)', [body.name])).rowCount) {
      throw conflict('A role with that name already exists');
    }
    const { rows } = await c.query<{ id: number }>('INSERT INTO roles(name, description) VALUES ($1,$2) RETURNING id', [
      body.name,
      body.description,
    ]);
    await c.query('INSERT INTO role_permissions(role_id, permission_key) SELECT $1, unnest($2::text[])', [rows[0].id, body.permissions]);
    return rows[0].id;
  });
  await audit(req, 'role.create', 'role', id, body);
  const { rows } = await query(`${ROLE_SELECT} WHERE r.id=$1 GROUP BY r.id`, [id]);
  res.status(201).json(rows[0]);
});

router.patch('/:id', requirePermission(P.ROLES_WRITE), async (req, res) => {
  const { id } = parse(intParam, req.params);
  const body = parse(
    z.object({
      name: z.string().min(2).max(60).optional(),
      description: z.string().max(300).optional(),
      permissions: permissionsSchema.optional(),
    }),
    req.body,
  );
  await withTransaction(async (c) => {
    const { rows } = await c.query<{ name: string; is_system: boolean }>('SELECT name, is_system FROM roles WHERE id=$1', [id]);
    const role = rows[0];
    if (!role) throw notFound('Role');
    if (role.is_system && body.name && body.name !== role.name) throw badRequest('System roles cannot be renamed');
    if (role.name === 'Administrator' && body.permissions) {
      throw badRequest('The Administrator role always has every permission');
    }
    if (body.name || body.description !== undefined) {
      await c.query('UPDATE roles SET name=COALESCE($1,name), description=COALESCE($2,description) WHERE id=$3', [
        body.name ?? null,
        body.description ?? null,
        id,
      ]);
    }
    if (body.permissions) {
      await c.query('DELETE FROM role_permissions WHERE role_id=$1', [id]);
      await c.query('INSERT INTO role_permissions(role_id, permission_key) SELECT $1, unnest($2::text[])', [id, body.permissions]);
    }
  });
  await audit(req, 'role.update', 'role', id, body);
  const { rows } = await query(`${ROLE_SELECT} WHERE r.id=$1 GROUP BY r.id`, [id]);
  res.json(rows[0]);
});

router.delete('/:id', requirePermission(P.ROLES_WRITE), async (req, res) => {
  const { id } = parse(intParam, req.params);
  const { rows } = await query<{ is_system: boolean; users: number }>(
    'SELECT is_system, (SELECT count(*)::int FROM user_roles WHERE role_id=$1) AS users FROM roles WHERE id=$1',
    [id],
  );
  if (!rows[0]) throw notFound('Role');
  if (rows[0].is_system) throw badRequest('System roles cannot be deleted');
  if (rows[0].users > 0) throw badRequest('Reassign the users of this role before deleting it');
  await query('DELETE FROM roles WHERE id=$1', [id]);
  await audit(req, 'role.delete', 'role', id);
  res.status(204).end();
});

export default router;
