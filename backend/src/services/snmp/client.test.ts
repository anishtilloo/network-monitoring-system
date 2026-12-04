import { describe, expect, it } from 'vitest';
import type snmp from 'net-snmp';
import { SnmpSession, type SnmpCredential } from './client.js';

const cred: SnmpCredential = { id: 1, name: 'p', version: '2c', port: 161, secret: { community: 'public' } };
const BASE = '1.3.6.1.2.1.4.21.1.7';

/** Replaces the net-snmp session with a fake that feeds `total` rows in batches of 40 and stops when the feed callback returns true. */
function fakeSession(total: number) {
  const s = new SnmpSession('127.0.0.1', cred);
  s.close();
  let fed = 0;
  let batches = 0;
  (s as unknown as { session: unknown }).session = {
    subtree: (_oid: string, _rep: number, feed: (vbs: snmp.Varbind[]) => boolean | void, done: () => void) => {
      while (fed < total) {
        const vbs: snmp.Varbind[] = [];
        for (let i = 0; i < 40 && fed < total; i++, fed++) vbs.push({ oid: `${BASE}.${fed}`, type: 64, value: '10.0.0.1' } as snmp.Varbind);
        batches++;
        if (feed(vbs)) break;
      }
      done();
    },
  };
  return { s, stats: () => ({ batches }) };
}

describe('SnmpSession.subtree maxRows', () => {
  it('stops the walk once maxRows rows are collected', async () => {
    const { s, stats } = fakeSession(1000);
    const rows = await s.subtree(BASE, 40, 100);
    expect(rows.size).toBe(100);
    expect(stats().batches).toBe(3); // 40 + 40 + 20 of the third batch, then stop
  });
  it('walks everything without a cap', async () => {
    const { s } = fakeSession(500);
    expect((await s.subtree(BASE, 40)).size).toBe(500);
  });
});
