import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { query, withTransaction } from '../db/pool.js';
import { requirePermission } from '../middleware/auth.js';
import { P } from '../rbac/permissions.js';
import { audit } from '../services/audit.js';
import { badRequest, conflict, notFound, parse, uuidParam } from '../utils/http.js';

const router = Router();

const USER_SELECT = `
  SELECT u.id, u.email, u.name, u.is_active, u.last_login_at, u.created_at,
         COALESCE(json_agg(json_build_object('id', r.id, 'name', r.name) ORDER BY r.name)
                  FILTER (WHERE r.id IS NOT NULL), '[]') AS roles
    FROM users u
    LEFT JOIN user_roles ur ON ur.user_id = u.id
    LEFT JOIN roles r ON r.id = ur.role_id`;

router.get('/', requirePermission(P.USERS_READ), async (_req, res) => {
  const { rows } = await query(`${USER_SELECT} GROUP BY u.id ORDER BY u.created_at`);
  res.json(rows);
});

const createSchema = z.object({
  email: z.email(),
  name: z.string().min(1).max(120),
  password: z.string().min(8).max(128),
  roleIds: z.array(z.number().int()).min(1),
  isActive: z.boolean().default(true),
});

/** Prevent removing the last active administrator. */
async function assertAdminRemains(excludingUserId: string) {
  const { rows } = await query<{ n: number }>(
    `SELECT count(DISTINCT u.id)::int AS n FROM users u
       JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id
      WHERE r.name = 'Administrator' AND u.is_active AND u.id <> $1`,
    [excludingUserId],
  );
  if (rows[0].n === 0) throw badRequest('At least one active Administrator must remain');
}

router.post('/', requirePermission(P.USERS_WRITE), async (req, res) => {
  const body = parse(createSchema, req.body);
  const hash = await bcrypt.hash(body.password, 12);
  const id = await withTransaction(async (c) => {
    const exists = await c.query('SELECT 1 FROM users WHERE email = $1', [body.email.toLowerCase()]);
    if (exists.rowCount) throw conflict('A user with that email already exists');
    const { rows } = await c.query<{ id: string }>(
      'INSERT INTO users(email, name, password_hash, is_active) VALUES ($1,$2,$3,$4) RETURNING id',
      [body.email.toLowerCase(), body.name, hash, body.isActive],
    );
    await c.query('INSERT INTO user_roles(user_id, role_id) SELECT $1, unnest($2::int[])', [rows[0].id, body.roleIds]);
    return rows[0].id;
  });
  await audit(req, 'user.create', 'user', id, { email: body.email, roleIds: body.roleIds });
  const { rows } = await query(`${USER_SELECT} WHERE u.id = $1 GROUP BY u.id`, [id]);
  res.status(201).json(rows[0]);
});

const updateSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  password: z.string().min(8).max(128).optional(),
  roleIds: z.array(z.number().int()).min(1).optional(),
  isActive: z.boolean().optional(),
});

router.patch('/:id', requirePermission(P.USERS_WRITE), async (req, res) => {
  const { id } = parse(uuidParam, req.params);
  const body = parse(updateSchema, req.body);

  if (id === req.user!.id && body.isActive === false) throw badRequest('You cannot deactivate your own account');

  await withTransaction(async (c) => {
    const found = await c.query('SELECT 1 FROM users WHERE id = $1', [id]);
    if (!found.rowCount) throw notFound('User');

    if (body.isActive === false || body.roleIds) {
      const willBeAdmin = body.roleIds
        ? (await c.query(`SELECT 1 FROM roles WHERE name='Administrator' AND id = ANY($1)`, [body.roleIds])).rowCount
        : 1;
      if (body.isActive === false || !willBeAdmin) await assertAdminRemains(id);
    }

    if (body.name !== undefined) await c.query('UPDATE users SET name=$1 WHERE id=$2', [body.name, id]);
    if (body.isActive !== undefined) {
      await c.query('UPDATE users SET is_active=$1 WHERE id=$2', [body.isActive, id]);
      if (!body.isActive) await c.query('UPDATE refresh_tokens SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL', [id]);
    }
    if (body.password) {
      await c.query('UPDATE users SET password_hash=$1 WHERE id=$2', [await bcrypt.hash(body.password, 12), id]);
      await c.query('UPDATE refresh_tokens SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL', [id]);
    }
    if (body.roleIds) {
      await c.query('DELETE FROM user_roles WHERE user_id=$1', [id]);
      await c.query('INSERT INTO user_roles(user_id, role_id) SELECT $1, unnest($2::int[])', [id, body.roleIds]);
    }
    await c.query('UPDATE users SET updated_at=now() WHERE id=$1', [id]);
  });

  await audit(req, 'user.update', 'user', id, { ...body, password: body.password ? '***' : undefined });
  const { rows } = await query(`${USER_SELECT} WHERE u.id = $1 GROUP BY u.id`, [id]);
  res.json(rows[0]);
});

router.delete('/:id', requirePermission(P.USERS_WRITE), async (req, res) => {
  const { id } = parse(uuidParam, req.params);
  if (id === req.user!.id) throw badRequest('You cannot delete your own account');
  await assertAdminRemains(id);
  const { rowCount } = await query('DELETE FROM users WHERE id = $1', [id]);
  if (!rowCount) throw notFound('User');
  await audit(req, 'user.delete', 'user', id);
  res.status(204).end();
});

export default router;
