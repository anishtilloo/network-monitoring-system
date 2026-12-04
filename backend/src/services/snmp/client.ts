import snmp from 'net-snmp';
import { config } from '../../config.js';

export type SnmpSecret =
  | { community: string }
  | {
      username: string;
      level: 'noAuthNoPriv' | 'authNoPriv' | 'authPriv';
      authProtocol?: 'md5' | 'sha' | 'sha256' | 'sha512';
      authKey?: string;
      privProtocol?: 'des' | 'aes' | 'aes256b' | 'aes256r';
      privKey?: string;
    };

export interface SnmpCredential {
  id: number;
  name: string;
  version: '1' | '2c' | '3';
  port: number;
  secret: SnmpSecret;
}

export interface SnmpOptions {
  timeout?: number;
  retries?: number;
}

/** Thin promise-based wrapper around a net-snmp session. Always call close(). */
export class SnmpSession {
  private session: snmp.Session;

  constructor(
    public readonly ip: string,
    cred: SnmpCredential,
    opts: SnmpOptions = {},
  ) {
    const common = {
      port: cred.port,
      timeout: opts.timeout ?? config.SNMP_TIMEOUT_MS,
      retries: opts.retries ?? config.SNMP_RETRIES,
    };
    if (cred.version === '3') {
      const s = cred.secret as Extract<SnmpSecret, { username: string }>;
      const user: snmp.User = {
        name: s.username,
        level: snmp.SecurityLevel[s.level],
        authProtocol: s.authProtocol ? snmp.AuthProtocols[s.authProtocol] : undefined,
        authKey: s.authKey,
        privProtocol: s.privProtocol ? snmp.PrivProtocols[s.privProtocol] : undefined,
        privKey: s.privKey,
      };
      this.session = snmp.createV3Session(ip, user, { ...common, version: snmp.Version3 } as snmp.SessionOptionsV3);
    } else {
      const s = cred.secret as { community: string };
      this.session = snmp.createSession(ip, s.community, {
        ...common,
        version: cred.version === '1' ? snmp.Version1 : snmp.Version2c,
      });
    }
    // Prevent unhandled 'error' events from crashing the process
    this.session.on('error', () => {});
  }

  /** GET a list of scalar OIDs. Missing objects resolve to null instead of throwing. */
  get(oids: string[]): Promise<Record<string, snmp.VarbindValue | null>> {
    return new Promise((resolve, reject) => {
      this.session.get(oids, (err, varbinds) => {
        if (err) {
          // v1 agents fail the whole PDU on noSuchName; caller can retry individually
          return reject(err);
        }
        const out: Record<string, snmp.VarbindValue | null> = {};
        for (const vb of varbinds ?? []) out[vb.oid] = snmp.isVarbindError(vb) ? null : vb.value;
        resolve(out);
      });
    });
  }

  /** GET that tolerates agents rejecting unknown OIDs by falling back to one-at-a-time. */
  async getSafe(oids: string[]): Promise<Record<string, snmp.VarbindValue | null>> {
    try {
      return await this.get(oids);
    } catch (err) {
      if (isTimeout(err)) throw err;
      const out: Record<string, snmp.VarbindValue | null> = {};
      for (const oid of oids) {
        try {
          Object.assign(out, await this.get([oid]));
        } catch {
          out[oid] = null;
        }
      }
      return out;
    }
  }

  /**
   * Walk an OID subtree. Returns map of index-suffix -> value. With `maxRows`, the walk stops once
   * that many rows are collected (net-snmp ends a subtree walk when the feed callback returns true).
   */
  subtree(baseOid: string, maxRepetitions = 20, maxRows = Infinity): Promise<Map<string, snmp.VarbindValue>> {
    return new Promise((resolve) => {
      const out = new Map<string, snmp.VarbindValue>();
      this.session.subtree(
        baseOid,
        maxRepetitions,
        (varbinds) => {
          for (const vb of varbinds) {
            if (out.size >= maxRows) return true;
            if (snmp.isVarbindError(vb)) continue;
            out.set(vb.oid.slice(baseOid.length + 1), vb.value);
          }
          return out.size >= maxRows;
        },
        // A missing subtree (or timeout) is treated as empty; callers decide on fallbacks
        () => resolve(out),
      );
    });
  }

  close() {
    try {
      this.session.close();
    } catch {
      /* already closed */
    }
  }
}

// ---------- value helpers ----------

export function toBigInt(v: snmp.VarbindValue | null | undefined): bigint | null {
  if (v == null) return null;
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') return BigInt(Math.trunc(v));
  if (Buffer.isBuffer(v)) {
    if (v.length === 0) return 0n;
    return BigInt('0x' + v.toString('hex'));
  }
  if (typeof v === 'string' && /^\d+$/.test(v)) return BigInt(v);
  return null;
}

export function toNum(v: snmp.VarbindValue | null | undefined): number | null {
  const b = toBigInt(v);
  return b == null ? null : Number(b);
}

export function toStr(v: snmp.VarbindValue | null | undefined): string | null {
  if (v == null) return null;
  if (Buffer.isBuffer(v)) {
    const s = v.toString('utf8');
    // Strip control chars; if mostly binary, return hex
    // eslint-disable-next-line no-control-regex
    return /[\x00-\x08\x0e-\x1f]/.test(s) ? v.toString('hex') : s.replace(/\0+$/, '').trim();
  }
  return String(v).trim();
}

export function toMac(v: snmp.VarbindValue | null | undefined): string | null {
  if (!Buffer.isBuffer(v) || v.length !== 6) return null;
  const mac = [...v].map((b) => b.toString(16).padStart(2, '0')).join(':');
  return mac === '00:00:00:00:00:00' ? null : mac;
}

export function isTimeout(err: unknown): boolean {
  return (err as Error)?.name === 'RequestTimedOutError' || /timed out/i.test((err as Error)?.message ?? '');
}
