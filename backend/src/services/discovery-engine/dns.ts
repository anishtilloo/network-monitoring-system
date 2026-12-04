import { Resolver } from 'node:dns/promises';

/** PTR lookup with a ~1 s timeout and a single try. Any failure yields null (DNS errors are silent). */
export async function reverseLookup(ip: string, servers: string[]): Promise<string | null> {
  try {
    const resolver = new Resolver({ timeout: 1000, tries: 1 });
    if (servers.length) resolver.setServers(servers);
    const names = await resolver.reverse(ip);
    const name = names[0]?.replace(/\.$/, '');
    return name ? name : null;
  } catch {
    return null;
  }
}
