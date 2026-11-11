import { z } from 'zod';

export const RANGES = {
  '1h': { window: '1 hour', bucket: '1 minute' },
  '6h': { window: '6 hours', bucket: '5 minutes' },
  '24h': { window: '24 hours', bucket: '15 minutes' },
  '7d': { window: '7 days', bucket: '1 hour' },
  '30d': { window: '30 days', bucket: '6 hours' },
} as const;

export const rangeSchema = z.object({ range: z.enum(['1h', '6h', '24h', '7d', '30d']).default('1h') });
