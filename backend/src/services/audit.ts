import type { Request } from 'express';
import { query } from '../db/pool.js';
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
    await query(
      `INSERT INTO audit_logs(user_id, user_email, action, entity, entity_id, details, ip)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [
        req.user?.id ?? null,
        req.user?.email ?? null,
        action,
        entity ?? null,
        entityId != null ? String(entityId) : null,
        details ? JSON.stringify(details) : null,
        clientIp(req),
      ],
    );
  } catch (err) {
    logger.warn({ err, action }, 'failed to write audit log');
  }
}
