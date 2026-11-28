import type { Request } from 'express';
import { prisma, type Prisma } from '../db/prisma.js';
import { clientIp } from '../utils/http.js';
import { logger } from '../utils/logger.js';

export async function audit(
  req: Request,
  action: string,
  entity?: string,
  entityId?: string | number | null,
  details?: Record<string, unknown>,
) {
  try {
    await prisma.auditLog.create({
      data: {
        user_id: req.user?.id ?? null,
        user_email: req.user?.email ?? null,
        action,
        entity: entity ?? null,
        entity_id: entityId != null ? String(entityId) : null,
        // Round-trip through JSON to drop undefined values, as the stored JSONB would
        details: details ? (JSON.parse(JSON.stringify(details)) as Prisma.InputJsonObject) : undefined,
        ip: clientIp(req),
      },
    });
  } catch (err) {
    logger.warn({ err, action }, 'failed to write audit log');
  }
}
