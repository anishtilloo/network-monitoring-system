import { describe, expect, it } from 'vitest';
import { reverseLookup } from './dns.js';

describe('reverseLookup', () => {
  it('returns null (no throw) within 2 s when the DNS server does not answer', async () => {
    const t0 = Date.now();
    await expect(reverseLookup('192.0.2.1', ['127.0.0.1'])).resolves.toBeNull();
    expect(Date.now() - t0).toBeLessThan(2000);
  }, 5000);
});
