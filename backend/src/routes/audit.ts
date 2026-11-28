import { Router } from 'express';
import { z } from 'zod';
import { prisma, type Prisma } from '../db/prisma.js';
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
  const where: Prisma.AuditLogWhereInput = {
    action: q.action ? { startsWith: q.action } : undefined,
    user_email: q.user ? { contains: q.user, mode: 'insensitive' } : undefined,
  };
  const [total, items] = await Promise.all([
    prisma.auditLog.count({ where }),
    prisma.auditLog.findMany({
      where,
      select: { id: true, user_email: true, action: true, entity: true, entity_id: true, details: true, ip: true, created_at: true },
      orderBy: { created_at: 'desc' },
      take: q.limit,
      skip: q.offset,
    }),
  ]);
  res.json({ total, items });
});

export default router;
