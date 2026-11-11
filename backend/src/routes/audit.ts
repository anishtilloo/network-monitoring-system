import { Router } from 'express';
import { z } from 'zod';
import { query } from '../db/pool.js';
import { requirePermission } from '../middleware/auth.js';
import { P } from '../rbac/permissions.js';
import { parse } from '../utils/http.js';

const router = Router();

router.get('/', requirePermission(P.AUDIT_READ), async (req, res) => {
  const q = parse(
    z.object({
      limit: z.coerce.number().int().min(1).max(500).default(100),
      offset: z.coerce.number().int().min(0).default(0),
      action: z.string().optional(),
      user: z.string().optional(),
    }),
    req.query,
  );
  const where: string[] = [];
  const params: unknown[] = [];
  if (q.action) {
    params.push(`${q.action}%`);
    where.push(`action LIKE $${params.length}`);
  }
  if (q.user) {
    params.push(`%${q.user}%`);
    where.push(`user_email ILIKE $${params.length}`);
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = await query<{ n: number }>(`SELECT count(*)::int AS n FROM audit_logs ${w}`, params);
  params.push(q.limit, q.offset);
  const { rows } = await query(
    `SELECT id, user_email, action, entity, entity_id, details, ip, created_at
       FROM audit_logs ${w} ORDER BY created_at DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
  );
  res.json({ total: total.rows[0].n, items: rows });
});

export default router;
