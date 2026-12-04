# NetXMS-style Continuous Discovery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Discovery spreads from seed routers through ARP and routing tables, probes harder, names devices via reverse DNS, and runs continuously in the background (passive every 15 min, active every 120 min), adding everything inside allowed subnets.

**Architecture:** A new pure-ish engine in `backend/src/services/discovery-engine/` (filter, neighbour parsing, breadth-first pipeline with injected I/O, settings, scheduler). The existing `services/discovery.ts` job runner becomes a thin wrapper that builds the pipeline's dependencies from Prisma/SNMP and records a `DiscoveryJob`. Manual jobs and both background loops call the same pipeline.

**Tech Stack:** Node 22 (see memory: Node 20.18 is too old for Prisma 7), Express 5, TypeScript (NodeNext, `.js` import suffixes), `net-snmp`, Prisma 7 + Postgres 16, Nuxt 4 / Vue 3, vitest (new).

**Spec:** `docs/superpowers/specs/2026-11-28-netxms-style-discovery-design.md`

## Global Constraints

- Defaults: passive 15 min (min 5), active 120 min (min 30), max hops 3 (0–5), DNS on, both loops **off** until saved with ≥ 1 allowed subnet and ≥ 1 readable credential.
- Discovery SNMP probe: 1.2 s timeout, 0 retries, credentials in order. Neighbour walks: normal session (1.5 s, 1 retry).
- Discovery reachability: up to 3 ICMP attempts (stop on first reply, ≤ 1 s each), TCP ports = today's `[80, 443, 22, 53, 445, 139, 8080, 62078, 5353]` + `[3389, 5985, 9100, 515, 631, 554, 8443, 23]`. **The 60 s poller keeps 1 attempt and today's ports.**
- Per-run cap: total candidates ≤ `DISCOVERY_MAX_HOSTS` (4096); on hit, stop adding and write a note; the job still completes.
- Background probing concurrency = `Math.max(1, Math.floor(DISCOVERY_CONCURRENCY / 2))`; neighbour-table reads of known devices: concurrency 8.
- Background jobs: `DiscoveryResult` rows only for new devices or SNMP-state changes; keep latest 200 background job rows.
- Manual "max 2 running" check counts only `trigger = 'manual'`.
- New permission `discovery:configure` ("Change automatic discovery settings and ignored IPs"), in Administrator (via ALL) and Network Operator.
- Env flag `ENABLE_BACKGROUND_DISCOVERY` (default `true`).
- Always-dropped addresses: `0.0.0.0`, `255.255.255.255`, `127.0.0.0/8`, `169.254.0.0/16`, `224.0.0.0/4`; ARP entries ending `.255`.
- Never log or store SNMP secrets.
- All imports use `.js` suffixes (NodeNext). Run backend commands from `backend/` with Node 22.

## Review Focus

1. **Huge allowed subnet** (e.g. `10.0.0.0/8`): it's a filter, never expanded. Saving must succeed; only `scan_ranges` is limited to 4096 hosts. Test in Task 8.
2. **Routers that list each other as next-hop** (routing loop): each IP is probed and read at most once per run, so the run terminates. Test in Task 6.
3. **Device deleted while a background run is in flight**: the ignored list is re-checked right before each insert, so it isn't re-created. Test in Task 6.
4. **Credentials unreadable after an `APP_ENCRYPTION_KEY` change while loops are on**: the run is recorded as failed with the existing `UNREADABLE_HINT` message, and the scheduler keeps ticking. Test in Task 9.
5. **Garbage table rows** (IPv6 ARP rows, next-hop `0.0.0.0`, next-hop equal to the device's own IP, 0-length or 16-byte addresses): skipped without throwing. Test in Task 2.

---

### Task 1: vitest and address-range helpers

**Files:**
- Modify: `backend/package.json` (devDependency `vitest`, script `"test": "vitest run"`)
- Create: `backend/vitest.config.ts` (`test.include: ['src/**/*.test.ts']`, `environment: 'node'`)
- Modify: `backend/src/utils/cidr.ts`
- Test: `backend/src/utils/cidr.test.ts`

**Interfaces:**
- Produces (in `utils/cidr.ts`):
  - `ipToInt(ip: string): number` and `intToIp(n: number): string` (export the existing helpers)
  - `type IpSpan = { start: number; end: number }`
  - `parseSpan(target: string): IpSpan` accepts the same syntax as `expandTargets` (CIDR /0–/32 allowed here, range, `a.b.c.d-N`, single IP) and throws `Error('Unrecognised target: …')` on bad input. It never expands.
  - `parseSpans(targets: string[]): IpSpan[]`
  - `inSpans(ip: string, spans: IpSpan[]): boolean`
  - `isReservedAddress(ip: string): boolean` covers the always-dropped list in Global Constraints.

- [ ] **Step 1: Install vitest and add the script and config** — `npm i -D vitest` in `backend/`.
- [ ] **Step 2: Write failing tests** in `cidr.test.ts`:

```ts
expect(inSpans('10.200.3.4', parseSpans(['10.0.0.0/8']))).toBe(true);
expect(inSpans('11.0.0.1', parseSpans(['10.0.0.0/8']))).toBe(false);
expect(inSpans('192.168.1.40', parseSpans(['192.168.1.10-50']))).toBe(true);
expect(inSpans('192.168.1.51', parseSpans(['192.168.1.10-50']))).toBe(false);
expect(parseSpan('172.16.0.5')).toEqual({ start: ipToInt('172.16.0.5'), end: ipToInt('172.16.0.5') });
expect(() => parseSpan('nope')).toThrow(/Unrecognised/);
for (const ip of ['0.0.0.0', '255.255.255.255', '127.0.0.1', '169.254.9.9', '239.1.1.1']) expect(isReservedAddress(ip)).toBe(true);
expect(isReservedAddress('10.0.0.1')).toBe(false);
expect(expandTargets(['10.0.0.0/30'], 10)).toEqual(['10.0.0.1', '10.0.0.2']); // unchanged behaviour
```

- [ ] **Step 3: Run** `npm test -- cidr` → FAIL (exports missing).
- [ ] **Step 4: Implement** the helpers. `parseSpan` reuses the CIDR/range parsing already in `expandTargets`. Refactor `expandTargets` to use `parseSpan` internally, keeping its `/8` minimum and host-limit errors.
- [ ] **Step 5: Run** `npm test -- cidr && npm run typecheck` → PASS.
- [ ] **Step 6: Commit** `feat(discovery): add vitest and address span helpers`

---

### Task 2: Neighbour table parsing and reading

**Files:**
- Modify: `backend/src/services/snmp/oids.ts` (add `ipNetToPhysicalPhysAddress: '1.3.6.1.2.1.4.35.1.4'`, `ipRouteNextHop: '1.3.6.1.2.1.4.21.1.7'`, `inetCidrRouteNextHop: '1.3.6.1.2.1.4.24.7.1.7'`)
- Create: `backend/src/services/discovery-engine/neighbours.ts`
- Test: `backend/src/services/discovery-engine/neighbours.test.ts`

**Interfaces:**
- Consumes: `SnmpSession.subtree`, `toMac` from `services/snmp/client.ts`; `isReservedAddress` (Task 1).
- Produces:
  - `type Neighbours = { arp: Map<string, string | null>; nextHops: Set<string> }` (ARP is IPv4 → MAC or null)
  - `parseLegacyArp(rows: Map<string, VarbindValue>): Map<string, string | null>`: index suffix `ifIndex.a.b.c.d`
  - `parsePhysicalArp(rows): Map<string, string | null>`: suffix `ifIndex.1.4.a.b.c.d`. Skip any addrType ≠ 1 or length ≠ 4.
  - `parseLegacyRoutes(rows): Set<string>`: the value is an IPv4 string or a 4-byte Buffer
  - `parseCidrRoutes(rows): Set<string>`: the value is an InetAddress. Accept only a 4-byte Buffer or an IPv4 string.
  - `readNeighbours(session: SnmpSession, ownIp: string): Promise<Neighbours>` walks all four tables in parallel. Merge ARP, preferring a non-null MAC. Drop reserved addresses, `.255`, `0.0.0.0` and `ownIp`.

- [ ] **Step 1: Write failing tests** with hand-built `Map`s:
  - `parseLegacyArp(new Map([['3.10.0.0.5', Buffer.from([0,0x1b,0x2c,0,0,1])]]))` → `{'10.0.0.5' => '00:1b:2c:00:00:01'}`
  - `parsePhysicalArp` keeps `'3.1.4.10.0.0.6'` and skips `'3.2.16.254.128.0.0.0.0.0.0.0.0.0.0.0.0.0.1'` (IPv6)
  - `parseLegacyRoutes(new Map([['10.1.0.0', '10.0.0.1'], ['0.0.0.0', '0.0.0.0']]))` → `{'10.0.0.1'}`
  - `parseCidrRoutes` accepts `Buffer.from([10,0,0,2])`. It skips `Buffer.alloc(0)` and a 16-byte buffer without throwing.
  - `readNeighbours` with a fake session (an object whose `subtree(oid)` returns canned maps; one table rejects/empty) returns the merged result without `ownIp` and without the `.255` entry.
- [ ] **Step 2: Run** `npm test -- neighbours` → FAIL.
- [ ] **Step 3: Implement** in `neighbours.ts`. Type the session parameter as `Pick<SnmpSession, 'subtree'>` so the fake fits.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(discovery): parse ARP and routing tables (legacy and RFC 4293/4292)`

---

### Task 3: Discovery-only reachability options

**Files:**
- Modify: `backend/src/services/reachability.ts`
- Test: `backend/src/services/reachability.test.ts`

**Interfaces:**
- Produces:
  - `export const DEFAULT_TCP_PORTS: number[]` (today's list)
  - `export const DISCOVERY_TCP_PORTS: number[]` (default + the 8 extra)
  - `checkReachability(ip, opts?: { timeoutMs?: number; tcpFallback?: boolean; icmpAttempts?: number; ports?: number[] })`. Defaults: `icmpAttempts: 1`, `ports: DEFAULT_TCP_PORTS`, so the poller's behaviour is unchanged. `icmpAttempts: 0` skips ICMP.
  - `export const DISCOVERY_REACH_OPTS = { timeoutMs: 1000, icmpAttempts: 3, ports: DISCOVERY_TCP_PORTS }`

- [ ] **Step 1: Write failing tests:** start a `net.createServer` on an ephemeral port on 127.0.0.1. `checkReachability('127.0.0.1', { icmpAttempts: 0, ports: [port] })` → `{ up: true, method: 'tcp' }`. Assert `DISCOVERY_TCP_PORTS` contains every `DEFAULT_TCP_PORTS` entry plus `3389, 5985, 9100, 515, 631, 554, 8443, 23`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.** Retry `icmpPing` up to `icmpAttempts` times, stopping on the first reply.
- [ ] **Step 4: Run** `npm test -- reachability && npm run typecheck` → PASS.
- [ ] **Step 5: Commit** `feat(discovery): configurable ping attempts and TCP ports for discovery`

---

### Task 4: Schema, migration and permission

**Files:**
- Modify: `backend/prisma/schema.prisma`
- Create: `backend/prisma/migrations/20261128000000_continuous_discovery/migration.sql`
- Modify: `backend/src/rbac/permissions.ts`, `backend/src/config.ts`

**Interfaces:**
- Produces Prisma models and fields exactly as spec §7:
  - `DiscoverySettings` (`@@map("discovery_settings")`, `id Int @id @default(1)`): `passive_enabled`, `passive_interval_min`, `active_enabled`, `active_interval_min`, `allowed_subnets String[]`, `scan_ranges String[]`, `seed_ips String[]`, `excluded_ranges String[]`, `credential_ids Int[]`, `max_hops`, `resolve_dns`, `dns_servers String[]`, `last_passive_at?`, `last_active_at?`, `updated_at`, `updated_by? @db.Uuid`
  - `DiscoveryIgnoredIp` (`@@map("discovery_ignored_ips")`): `ip String @id @db.Inet`, `reason String @default("deleted")`, `device_label String?`, `created_at`, `created_by String? @db.Uuid`
  - `DiscoveryJob` + `trigger String @default("manual")`, `seeds String[] @default([])`, `max_hops Int @default(3)`, `note String?`
  - `Device` + `dns_name String?`
- The migration SQL inserts the singleton row: `INSERT INTO discovery_settings (id) VALUES (1) ON CONFLICT DO NOTHING;`. Add CHECK constraints for `trigger IN ('manual','passive','active')`, `max_hops BETWEEN 0 AND 5`, `passive_interval_min >= 5` and `active_interval_min >= 30`.
- `P.DISCOVERY_CONFIGURE = 'discovery:configure'`, with a catalogue entry (category Discovery) and inclusion in Network Operator.
- `config.ENABLE_BACKGROUND_DISCOVERY` (same `'true'|'false'` transform as `ENABLE_POLLER`, default `'true'`).

- [ ] **Step 1: Edit** the schema and write the migration by hand. Match the style of `20260102000000_reachability`; columns are snake_case as in the schema.
- [ ] **Step 2: Apply** with `docker compose up -d db`, then in `backend/` run `npx prisma migrate deploy && npm run typecheck`. Expect "1 migration applied" and no type errors.
- [ ] **Step 3: Verify the seed row:** `npx prisma db execute --stdin <<< "SELECT id, passive_enabled, max_hops FROM discovery_settings"` returns one row `1 | f | 3`. Confirm `npm run dev` boots, and that `discovery:configure` appears in Admin → Roles.
- [ ] **Step 4: Commit** `feat(discovery): schema for settings, ignored IPs, job trigger and dns_name`

---

### Task 5: Candidate filter

**Files:**
- Create: `backend/src/services/discovery-engine/filter.ts`
- Test: `backend/src/services/discovery-engine/filter.test.ts`

**Interfaces:**
- Consumes: `IpSpan`, `inSpans`, `isReservedAddress` (Task 1).
- Produces:
  - `type CandidateSource = 'range' | 'seed' | 'arp' | 'route'`
  - `type Candidate = { ip: string; hop: number; source: CandidateSource; mac?: string | null }`
  - `type FilterContext = { mode: 'manual' | 'background'; allowed: IpSpan[]; excluded: IpSpan[]; ignored: Set<string>; typed: Set<string> }`. `typed` holds the targets and seeds a user typed in a manual job (expanded IPs).
  - `type Decision = 'add' | 'read-only' | 'drop'`
  - `decide(c: Candidate, ctx: FilterContext): Decision`

Rules, in order (spec §2):
1. Reserved address → `drop`.
2. In `typed` (manual only) → `add`. This overrides excluded and ignored.
3. In `excluded` or `ignored` → `drop`.
4. `source === 'seed'` → `add`.
5. Manual mode with `allowed` empty: `range` → `add`; `arp`/`route` → `add` (today's behaviour).
6. In `allowed` → `add`.
7. Not in `allowed`: `route` → `read-only`; everything else → `drop`. In manual mode with non-empty `allowed`, `range` IPs are always in `typed`, so they never reach this rule.

- [ ] **Step 1: Write failing tests,** one per rule. Include: background, `allowed=[10.0.0.0/24]`, route `172.31.0.1` → `read-only`; arp `172.31.0.9` → `drop`; seed `172.31.0.1` → `add`; an ignored IP that is also typed in a manual job → `add`; an ignored IP in background → `drop`; manual with empty `allowed`, arp `8.8.8.8` → `add`; `127.0.0.1` typed → `drop`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(discovery): candidate filter with allowed, excluded and ignored lists`

---

### Task 6: Breadth-first pipeline

**Files:**
- Create: `backend/src/services/discovery-engine/pipeline.ts`
- Test: `backend/src/services/discovery-engine/pipeline.test.ts`

**Interfaces:**
- Consumes: `Candidate`, `decide`, `FilterContext` (Task 5); `Neighbours` (Task 2); `SnmpCredential`, `SystemInfo` (existing).
- Produces:

```ts
export type KnownDevice = { id: string; snmp: boolean; credential: SnmpCredential | null };
export type ProbeHit = { cred: SnmpCredential; sys: SystemInfo };
export interface PipelineDeps {
  known(ip: string): Promise<KnownDevice | null>;
  isIgnored(ip: string): Promise<boolean>;          // re-checked immediately before every insert
  probeSnmp(ip: string): Promise<ProbeHit | null>;   // tries creds in order
  reach(ip: string): Promise<{ up: boolean; method: 'icmp' | 'tcp' | null; rttMs: number | null }>;
  readNeighbours(ip: string, cred: SnmpCredential): Promise<Neighbours>;
  saveSnmp(ip: string, hit: ProbeHit, c: Candidate): Promise<{ id: string; isNew: boolean; changed: boolean }>;
  saveReachable(ip: string, r: { up: boolean; method: string | null; rttMs: number | null }, c: Candidate): Promise<{ id: string; isNew: boolean; changed: boolean }>;
  saveArpOnly(ip: string, mac: string | null): Promise<{ id: string; isNew: boolean; changed: boolean }>;
  updateMac(ip: string, mac: string): Promise<void>;
  onResult(r: { ip: string; deviceId: string; source: CandidateSource | 'snmp' | 'ping'; responded: boolean; isNew: boolean; changed: boolean; sys?: SystemInfo }): Promise<void>;
  onProgress(p: { scanned: number; found: number; created: number; total: number }): void;
  shouldStop(): boolean;
}
export type PipelineOptions = {
  mode: 'manual' | 'background-passive' | 'background-active';
  start: Candidate[];               // hop-0 range IPs and seeds
  knownSources?: { ip: string; cred: SnmpCredential }[]; // passive: known SNMP devices read at hop 0, no probe
  maxHops: number; maxCandidates: number; concurrency: number;
  pingSweep: boolean; readTables: boolean;
  filter: Omit<FilterContext, 'mode'>;
};
export type PipelineResult = { scanned: number; found: number; created: number; capped: boolean; readOnlyRouters: string[]; snmpResponders: { id: string; ip: string; cred: SnmpCredential }[]; unmanagedIds: string[] };
export function runPipeline(opts: PipelineOptions, deps: PipelineDeps): Promise<PipelineResult>;
```

Behaviour (spec §1–§4, §6):
- Process hop by hop with `mapLimit` (from `utils/cidr.ts`). Keep a `seen` set so each IP is decided and probed at most once. Once `seen.size` reaches `maxCandidates`, set `capped` and enqueue nothing more.
- For each candidate: `decide`. `drop` → skip. `read-only` → `probeSnmp`; on a hit, push to `readOnlyRouters` and queue its neighbours (no save, no ping).
- `add`:
  - **Known SNMP device in background modes:** no probe, but it is a table source.
  - **Known non-SNMP device in passive mode:** skip.
  - **Known non-SNMP device in active mode:** `probeSnmp` only. On a hit, call `saveSnmp` (upgrade); on a miss, do nothing.
  - **Otherwise:** `probeSnmp`. On a hit, `saveSnmp`. On a miss with `pingSweep`, `reach`, and `saveReachable` if up. On a miss for an `arp` candidate that doesn't answer, `saveArpOnly`.
  - Call `isIgnored` before any insert of a **new** IP (that is, when `known` returned null), except for `typed` IPs.
- `knownSources` tables are read first, with concurrency 8 (not `opts.concurrency`). Their IPs count as seen.
- Neighbour reading: only when `readTables` and `hop < maxHops`, for SNMP responders, `read-only` hits and `knownSources`. ARP entries become `arp` candidates at hop+1 (MAC kept) and next-hops become `route` candidates. For an ARP IP that's already known, call `updateMac(ip, mac)` when a MAC is present.
- Errors in one candidate are caught and logged, and they don't stop the run. Errors from `onResult`/save **do** propagate (database down ⇒ job fails, as today).

- [ ] **Step 1: Write failing tests** with in-memory fake deps (a `Map` of fake devices and fake tables):
  - **hop limit:** seed A → route B → route C → route D with `maxHops: 2`. A, B and C are probed; D never is.
  - **loop:** routers A and B list each other. Each is probed exactly once and the run resolves.
  - **read-only (1a):** background, allowed `10.0.0.0/24`. Seed `10.0.0.1` has route next-hop `172.31.0.1`, which answers SNMP and has ARP `10.0.0.50` and `172.31.0.9`. `10.0.0.50` is added, `172.31.0.1` isn't saved (it's in `readOnlyRouters`), and `172.31.0.9` is dropped.
  - **ignored mid-run:** `isIgnored('10.0.0.50')` flips to true after the run starts, so `saveReachable` and `saveArpOnly` are never called for it.
  - **cap:** 10 ARP neighbours with `maxCandidates: 5` → `capped: true`, 5 decided.
  - **passive known devices:** a known SNMP device in `knownSources` is never passed to `probeSnmp`, but its neighbours are read. A known non-SNMP ARP neighbour isn't probed in passive mode, but in active mode it's passed to `probeSnmp` and upgraded on a hit.
  - **ARP-only:** an ARP candidate that answers nothing is saved via `saveArpOnly` with its MAC.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** `npm test` → all PASS.
- [ ] **Step 5: Commit** `feat(discovery): breadth-first discovery pipeline`

---

### Task 7: Manual jobs on the new pipeline, plus DNS names

**Files:**
- Create: `backend/src/services/discovery-engine/dns.ts`
- Create: `backend/src/services/discovery-engine/deps.ts` (the real Prisma/SNMP `PipelineDeps`)
- Modify: `backend/src/services/discovery.ts`, `backend/src/routes/discovery.ts`
- Test: `backend/src/services/discovery-engine/dns.test.ts`

**Interfaces:**
- Produces:
  - `reverseLookup(ip: string, servers: string[]): Promise<string | null>`: a `node:dns/promises` `Resolver({ timeout: 1000, tries: 1 })`. Call `setServers(servers)` when the list is non-empty. Return the first PTR name without a trailing dot, or null on any error.
  - `buildDeps(ctx: { jobId: string; trigger: 'manual'|'passive'|'active'; creds: SnmpCredential[]; resolveDns: boolean; dnsServers: string[]; typed: Set<string> }): PipelineDeps`
    - `probeSnmp` is today's `probe()`, moved here.
    - `reach` is `checkReachability(ip, DISCOVERY_REACH_OPTS)`.
    - `saveSnmp` and `saveReachable` reuse `upsertSnmpDevice` and `upsertDeviceByIp` (moved here). `discovered_via` is `seed` for seed candidates, `route` for route candidates, and as today otherwise.
    - After a save, when `resolveDns` is on: PTR lookup, set `dns_name`, and set `hostname` if it's null and the device isn't SNMP.
    - When a `typed` IP is saved, delete its `discovery_ignored_ips` row.
    - `onResult` writes a `DiscoveryResult` for every result when `trigger === 'manual'`. For other triggers it writes one only when `isNew || changed`.
  - `runDiscoveryJob(jobId: string): Promise<void>` keeps its signature. It reads `seeds` and `max_hops` from the job, loads the settings row for `allowed/excluded/dns`, and runs `runPipeline({ mode: 'manual', … })`. It writes `note` when `capped` or when `readOnlyRouters` is non-empty, e.g. `"Read 2 routers outside the allowed subnets (not added): 172.31.0.1, 172.31.0.2"`. The first poll then runs as today.
  - `POST /jobs` body adds `seeds: z.array(z.string()).max(32).default([])` (each must be IPv4) and `maxHops: z.number().int().min(0).max(5).default(3)`. The running-count check uses `where: { status: { in: [...] }, trigger: 'manual' }`.
  - `GET /jobs` accepts `?trigger=manual|passive|active` and returns `trigger` and `note`. `GET /jobs/:id` returns `seeds`, `max_hops`, `note`, `trigger`.
  - Device list search (`routes/devices.ts`) adds `like('dns_name')`, and `deviceSelect` adds `dns_name`.

- [ ] **Step 1: Write a failing test** for `reverseLookup`: it returns null for `'192.0.2.1'` with servers `['127.0.0.1']` (nothing listening on port 53) within 2 s, without throwing.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement** `dns.ts`, `deps.ts` and the `discovery.ts` and route changes. Delete the now-moved `probe` and `harvestArp` from `discovery.ts`.
- [ ] **Step 4: Run** `npm test && npm run typecheck` → PASS.
- [ ] **Step 5: Verify against the simulators:**
  - Run `docker compose --profile demo up -d --build`.
  - In the UI, start a manual scan with **targets empty except** `172.30.0.11`, and seeds `172.30.0.11`.
  - Expect `172.30.0.12`, `.13` and the API container `.2` to be found via ARP and route, and `.12`/`.13` to be SNMP-managed.
  - Expect the job row to have `trigger = 'manual'` and the seed's `discovered_via = 'seed'`.
- [ ] **Step 6: Commit** `feat(discovery): manual scans use the pipeline; seeds, hops and DNS names`

---

### Task 8: Settings and ignored-IP API; delete records an ignore

**Files:**
- Create: `backend/src/services/discovery-engine/settings.ts`
- Modify: `backend/src/routes/discovery.ts`, `backend/src/routes/devices.ts`
- Test: `backend/src/services/discovery-engine/settings.test.ts`

**Interfaces:**
- Produces:
  - `type SettingsInput` (camelCase API shape): `passiveEnabled, passiveIntervalMin, activeEnabled, activeIntervalMin, allowedSubnets, scanRanges, seedIps, excludedRanges, credentialIds, maxHops, resolveDns, dnsServers`
  - `settingsSchema` (zod). `validateSettings(input: SettingsInput, readableCredentialCount: number): string[]` returns error messages, where an empty array means valid. The checks:
    - every entry of `allowedSubnets` and `excludedRanges` passes `parseSpan`
    - `scanRanges` expands (via `expandTargets`) to ≤ `DISCOVERY_MAX_HOSTS`
    - `seedIps` and `dnsServers` are IPv4
    - enabling either loop requires ≥ 1 allowed subnet and `readableCredentialCount ≥ 1`
    - interval and hop bounds are as in Global Constraints
  - `getSettings(): Promise<DiscoverySettings>`, `saveSettings(input, userId): Promise<DiscoverySettings>`
  - `resolveCredentials(ids: number[]): Promise<{ creds: SnmpCredential[]; unreadable: string[] }>`: empty `ids` means all profiles ordered by id. It delegates to `loadCredentials`.
- Routes (in `routes/discovery.ts`):
  - `GET /settings` (`DISCOVERY_READ`) returns the settings plus `nextPassiveAt`, `nextActiveAt`, `passiveRunning` and `activeRunning`. These come from the scheduler's `getSchedulerState()` (Task 9). Until Task 9 lands, stub them as null/false.
  - `PUT /settings` (`DISCOVERY_CONFIGURE`): a 400 response carries the `validateSettings` errors in `details`. On success, write `audit(req, 'discovery.settings', 'discovery_settings', '1', body)`.
  - `GET /ignored` (`DISCOVERY_READ`), `POST /ignored` `{ ip, reason? }` and `DELETE /ignored/:ip` (`DISCOVERY_CONFIGURE`, audited).
  - `DELETE /api/devices/:id` runs in one `prisma.$transaction`: delete the device, then upsert `discovery_ignored_ips` with `{ ip, reason: 'deleted', device_label: display_name ?? hostname ?? sys_name, created_by: req.user.id }`.

- [ ] **Step 1: Write failing tests** for `validateSettings`:
  - allowed `['10.0.0.0/8']` with scan ranges `['10.0.0.0/24']` is valid (**Review Focus 1**)
  - scan ranges `['10.0.0.0/16']` produce an error mentioning `4096`
  - `passiveEnabled: true` with empty allowed produces an error
  - `activeEnabled: true` with 0 readable credentials produces an error
  - `passiveIntervalMin: 2` produces an error
  - `seedIps: ['router.local']` produces an error
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** `npm test && npm run typecheck` → PASS.
- [ ] **Step 5: Verify:**
  - `curl` (with an admin access token) `PUT /api/discovery/settings` with `passiveEnabled: true` and no allowed subnets → 400. Then send valid settings → 200, and an audit row exists.
  - Delete a device, then `GET /api/discovery/ignored` → its IP is listed.
- [ ] **Step 6: Commit** `feat(discovery): settings and ignored-IP API; deleted devices stay deleted`

---

### Task 9: Background scheduler

**Files:**
- Create: `backend/src/services/discovery-engine/scheduler.ts`
- Modify: `backend/src/index.ts` (start after `startPoller()` when `config.ENABLE_BACKGROUND_DISCOVERY`, stop in `shutdown`), `backend/src/routes/discovery.ts` (`POST /settings/run`, real scheduler state in `GET /settings`)
- Test: `backend/src/services/discovery-engine/scheduler.test.ts`

**Interfaces:**
- Produces:
  - `dueKinds(s: Pick<DiscoverySettings, 'passive_enabled'|'passive_interval_min'|'last_passive_at'|'active_enabled'|'active_interval_min'|'last_active_at'>, now: Date, bootAt: Date, running: { passive: boolean; active: boolean }): ('passive'|'active')[]`. This is pure. Passive becomes due 60 s after boot if never run, then every interval. Active becomes due one interval after boot if never run. Nothing is due while disabled or while that kind is running.
  - `runBackground(kind: 'passive'|'active', run?: typeof runPipeline): Promise<void>`
    - Create a `DiscoveryJob` with `trigger` = kind, `targets` = scan ranges (active) or `[]` (passive), and `credential_ids`.
    - Resolve the credentials. If none are readable, mark the job `failed` with the `UNREADABLE_HINT` message and return without throwing (**Review Focus 4**).
    - Run the pipeline. Passive: `knownSources` = devices with `snmp_enabled && credential_id && snmp_reachable !== false`, plus seeds as `start`. Active: `start` = the expanded `scan_ranges` plus seeds. Concurrency is half of `DISCOVERY_CONCURRENCY`.
    - Set `last_*_at`, then finish the job.
    - Give new devices the first poll.
    - Prune background jobs beyond the latest 200: `trigger <> 'manual'`, ordered by `created_at desc`, skip 200.
  - `startDiscoveryScheduler(): void` ticks every 30 s. Each tick re-reads settings and launches the due kinds without awaiting them. It tracks `running` in memory.
  - `stopDiscoveryScheduler(): void`
  - `triggerNow(kind): boolean` returns false if that kind is already running.
  - `getSchedulerState(): { nextPassiveAt: Date | null; nextActiveAt: Date | null; passiveRunning: boolean; activeRunning: boolean }`
  - `POST /settings/run` `{ kind }` (`DISCOVERY_RUN`) → 202, or 409 `"A passive run is already in progress"`.

- [ ] **Step 1: Write failing tests:**
  - `dueKinds`: never-run passive, enabled, `now = boot + 30 s` → `[]`; at `boot + 61 s` → `['passive']`.
  - `last_passive_at = now - 14 min`, interval 15 → `[]`; at 16 min → `['passive']`.
  - Disabled → `[]`.
  - Running → `[]`.
  - Active never run at `boot + 119 min` → `[]`; at 121 → `['active']`.
  - For `runBackground`, mock `resolveCredentials` (via `vi.mock('./settings.js')`) to return no readable creds. Assert that the job update gets `status: 'failed'` and that the promise resolves.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** `npm test && npm run typecheck` → PASS.
- [ ] **Step 5: Verify with the simulators:**
  - Save settings with allowed `172.30.0.0/24`, seed `172.30.0.11` and passive on.
  - Delete all devices, then clear the ignored list.
  - `POST /settings/run {kind:'passive'}`. The seed plus its neighbours appear within about 30 s, and the job has `trigger = 'passive'`.
  - Delete `172.30.0.13` and run again: it does **not** come back.
- [ ] **Step 6: Commit** `feat(discovery): background passive and active discovery scheduler`

---

### Task 10: Frontend

**Files:**
- Modify: `frontend/app/pages/discovery.vue`, `frontend/app/pages/devices/index.vue`, `frontend/app/pages/devices/[id].vue`, `frontend/app/utils/format.ts`

**Interfaces:**
- Consumes: the API from Tasks 7–9; `auth.can('discovery:configure')`.
- Produces (UI, spec §9):
  - **Automatic discovery card** above "New scan":
    - passive and active switches with interval number inputs
    - textareas for allowed subnets, scan ranges, seed IPs, excluded ranges and DNS servers (one per line)
    - credential order, reusing the existing credential checkbox list in order
    - max hops (0–5) and a DNS toggle
    - last and next run per loop, from `GET /settings`
    - "Run now" per loop, and Save
    - inline errors from `details`
    - read-only (disabled inputs, no Save) without `discovery:configure`
    - a hint under DNS servers: "Leave empty to use the server's resolver. Inside Docker this may not know your internal names."
  - **Ignored IPs** list in the same card: IP, name, date, and a "Stop ignoring" button.
  - **New scan** gets a "Seed devices" textarea and max hops, sent as `seeds` and `maxHops`.
  - **Scan history** gets a trigger badge (Manual / Passive / Active), a trigger filter select, and the job `note` shown in the results header.
  - **Device list** gets a "Source" select: All / SNMP / Non-SNMP, mapped to the existing `managed=true|false` query param.
  - `deviceName()` order becomes `display_name → hostname → sys_name → dns_name → ip`.
  - **Device delete confirm** (`[id].vue:113`): `Delete ${name} and all of its metrics? Automatic discovery will ignore ${ip} until you stop ignoring it on the Discovery page.`

- [ ] **Step 1: Implement** the changes, following the existing card, `input`, `btn` and badge classes.
- [ ] **Step 2: Run** `npx nuxi typecheck` in `frontend/` → no errors.
- [ ] **Step 3: Verify in the browser** with the demo profile:
  - Save settings.
  - Run passive.
  - The job shows a Passive badge.
  - The Non-SNMP filter shows the API container.
  - Deleting a device lists it under Ignored IPs, and "Stop ignoring" removes it.
  - Logged in as a Viewer, the card is read-only.
- [ ] **Step 4: Commit** `feat(discovery): automatic discovery settings, ignored IPs and source filter UI`

---

### Task 11: Docs and end-to-end check

**Files:**
- Modify: `README.md` (Discovery section: seeds, neighbour tables, automatic discovery, allowed/excluded subnets, the ignored list, the `ENABLE_BACKGROUND_DISCOVERY` flag), `backend/.env.example` and `.env.example` (add `ENABLE_BACKGROUND_DISCOVERY=true`)

- [ ] **Step 1: Write** the README section, under about 25 lines, in the style of the existing Features list.
- [ ] **Step 2: Run** `npm test && npm run typecheck && npm run build` in `backend/`, and `npx nuxi typecheck` in `frontend/` → all pass.
- [ ] **Step 3: Write the user's real-network check** as a short checklist in the README:
  - set seeds to the core router / L3 switch, and allowed subnets to the LAN ranges
  - run passive
  - compare the device count with the earlier 10–12
  - if a router's ARP or route tables come back empty, capture `snmpwalk -v2c -c <community> <router> 1.3.6.1.2.1.4.35.1.4` and `1.3.6.1.2.1.4.24.7.1.7` for a parser fixture
- [ ] **Step 4: Commit** `docs: automatic discovery`
