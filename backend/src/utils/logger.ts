import { pino } from 'pino';
import { config } from '../config.js';

export const logger = pino({
  level: config.LOG_LEVEL,
  base: { service: 'ems-api' },
  redact: ['req.headers.authorization', 'req.headers.cookie', '*.password', '*.community', '*.authKey', '*.privKey'],
});
