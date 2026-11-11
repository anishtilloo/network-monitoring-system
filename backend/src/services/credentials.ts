import { query } from '../db/pool.js';
import { decryptJson } from '../utils/crypto.js';
import { logger } from '../utils/logger.js';
import type { SnmpCredential, SnmpSecret } from './snmp/client.js';

interface Row {
  id: number;
  name: string;
  version: '1' | '2c' | '3';
  port: number;
  secret_enc: string;
}

export const UNREADABLE_HINT =
  'was saved with a different APP_ENCRYPTION_KEY and cannot be decrypted. Edit the profile and re-enter its community / keys.';

/** Decrypt a stored secret; null when it was encrypted with a different APP_ENCRYPTION_KEY. */
export function tryDecryptSecret(secretEnc: string): SnmpSecret | null {
  try {
    return decryptJson<SnmpSecret>(secretEnc);
  } catch {
    return null;
  }
}

/** Load profiles in the caller's order (the order they are tried), separating unreadable ones. */
export async function loadCredentials(ids: number[]): Promise<{ creds: SnmpCredential[]; unreadable: string[] }> {
  if (!ids.length) return { creds: [], unreadable: [] };
  const { rows } = await query<Row>('SELECT * FROM snmp_credentials WHERE id = ANY($1)', [ids]);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const creds: SnmpCredential[] = [];
  const unreadable: string[] = [];
  for (const id of ids) {
    const r = byId.get(id);
    if (!r) continue;
    const secret = tryDecryptSecret(r.secret_enc);
    if (!secret) {
      unreadable.push(r.name);
      logger.warn({ credentialId: r.id, name: r.name }, `SNMP credential ${UNREADABLE_HINT}`);
      continue;
    }
    creds.push({ id: r.id, name: r.name, version: r.version, port: r.port, secret });
  }
  return { creds, unreadable };
}

export async function getCredentials(ids: number[]): Promise<SnmpCredential[]> {
  return (await loadCredentials(ids)).creds;
}

export async function getCredential(id: number): Promise<SnmpCredential | null> {
  return (await getCredentials([id]))[0] ?? null;
}
