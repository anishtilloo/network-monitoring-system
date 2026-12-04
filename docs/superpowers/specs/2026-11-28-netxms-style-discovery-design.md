# NetXMS-style continuous discovery — design

Date: 2026-11-28
Status: approved by the user (approach B; 1a; 2a)

## Why

A discovery scan of the real network found 10–12 of roughly 200 devices. The current scan
reads ARP tables only from devices that answered SNMP, reads only the legacy ARP table,
never follows routing tables, pings once, and runs only when someone starts a job. NetXMS
finds devices mainly by spreading outward from seed routers through their ARP and routing
tables, probes harder before giving up, and keeps doing this in the background. We want the
same, so the app shows (close to) every device on the network and keeps up as devices appear.

Success: after entering the core router / L3 switch as seeds and setting the allowed subnets,
the device list grows to roughly the real device count without manually listing every range,
and new devices show up on their own within one background interval.

## Goals

1. **Seed devices**: IPs (core router, L3 switches) that are probed first and whose tables are
   read, even when they lie outside the scan ranges.
2. **Neighbour reading** from every SNMP device: both ARP tables and the routing table.
3. **Recursive spread**: new SNMP devices found from neighbour tables have their own tables read,
   up to a configurable hop limit (default 3).
4. **Harder probing**: up to 3 ping attempts, more TCP ports, every selected SNMP profile in order.
5. **Reverse DNS names** for discovered IPs, so non-SNMP devices stop showing as bare IPs.
6. **Background passive discovery** (default every 15 min): read neighbour tables of all
   monitored SNMP devices and add new devices.
7. **Background active discovery** (default every 120 min): re-sweep saved scan ranges.
8. **Auto-add policy (decided: option 1)**: anything found inside the **allowed subnets** is
   added automatically, including ping-only and ARP-only devices. Anything outside is ignored.
   Non-SNMP devices are clearly labelled and filterable in the device list.
9. **Settings UI** on the Discovery page with on/off switches, intervals, subnets, seeds,
   credentials, hop limit, DNS toggle, last/next run, and "run now".
10. Manual scan jobs keep working and use the same improved pipeline (plus a seeds field).

## Non-goals

- SNMP trap / syslog listeners as discovery sources (option C; possible later).
- DNS zone transfers (AXFR) as a candidate source.
- An approval queue for found devices (option 2 was rejected).
- Automatically deleting devices that disappear.
- IPv6, LLDP/CDP/FDB topology, NetXMS agent / SSH / Modbus / EtherNet/IP probing.
- Scripted discovery filters (NetXMS `Hook::DiscoveryFilter`).

## Anti-goals (would make this a failure even if it works)

- Devices outside the allowed subnets appearing in the app from background discovery.
- Background discovery slowing the 60 s poller so device status goes stale.
- Background discovery flooding the network (unbounded concurrency or a recursion loop).
- Background runs blocking a user from starting a manual scan.
- SNMP secrets written to logs or job rows.

## Constraints (from the current code)

- Backend: Express 5 + TypeScript, `net-snmp`, Prisma 7 on Postgres 16, in-process timers
  (see `services/poller.ts` `startPoller`). Migrations are Prisma SQL migrations in
  `backend/prisma/migrations`, applied on boot by `db/migrate.ts`.
- Discovery today lives in `backend/src/services/discovery.ts` (`runDiscoveryJob`, `probe`,
  `harvestArp`, `upsertDeviceByIp`) with reachability in `services/reachability.ts`.
- Manual jobs are capped at 2 queued/running (`routes/discovery.ts` `POST /jobs`) and
  `DISCOVERY_MAX_HOSTS` = 4096 per job.
- Devices are unique by `ip`. `discovered_via` is a free string (`manual | snmp-scan | arp | ping`).
- Permissions: `discovery:read`, `discovery:run`, `credentials:manage` in `rbac/permissions.ts`.
- Frontend: Nuxt 4 page `frontend/app/pages/discovery.vue`; device list `pages/devices/index.vue`
  already has search/status/type/location filters.
- There is no test framework in the repo yet.
- The demo profile (`docker compose --profile demo`) runs 3 net-snmp simulators on
  172.30.0.0/24 that ping each other, so their ARP tables are populated — usable for testing.

## Approaches considered

- **A. Smarter manual scan only** — seeds, both ARP tables, routing tables, recursion, harder
  probing, DNS names; still started by hand. Smallest; fixes the device count directly.
- **B. A + continuous background discovery** — the same pipeline, also run by a background
  passive loop and a scheduled active sweep, with settings and an allowed-subnet filter.
  This is how NetXMS works.
- **C. B + trap/syslog listeners** — adds devices that send traps/syslog to us. Needs UDP
  162/514 listeners and Docker changes; adds little for the current problem.

**Picked: B.** It matches NetXMS and keeps the inventory current without manual scans. A's
pipeline is built first as a shared module so both manual jobs and the background loops use it.

## Design

### 1. Shared discovery pipeline

Refactor `services/discovery.ts` into a pipeline both manual jobs and background runs call:

```
candidates ──► filter ──► probe ──► upsert ──► (SNMP responder & hop < max) ──► read neighbours ──► candidates
```

- **Candidate** = `{ ip, hop, source, mac? }`, source ∈ `range | seed | arp | route`.
- **Breadth-first by hop.** Seeds and range IPs are hop 0. Neighbours read from a hop-N device
  are hop N+1. Neighbour tables are read only from SNMP responders with `hop < maxHops`.
- **De-duplicate** per run: each IP is probed at most once per run.
- **Hard caps per run**: total candidates ≤ `DISCOVERY_MAX_HOSTS`; when hit, stop adding and
  record that in the job's `error`/note field (job still completes).

### 2. Candidate filter

Always drop: network/broadcast of a range, `0.0.0.0`, `127.0.0.0/8`, `169.254.0.0/16`,
`224.0.0.0/4`, `255.255.255.255`, and addresses ending `.255` from ARP (as today).

Always drop, in every run (manual or background), unless the user typed the IP as a target
or seed in a manual job:

- **Excluded ranges** (`excluded_ranges` setting: CIDRs/ranges such as guest Wi-Fi).
- **Ignored IPs** (`discovery_ignored_ips` table). Deleting a device adds its IP here, so
  background discovery doesn't bring it back. Un-ignoring removes the row.

Allowed subnets (from settings), **decided: "read but don't add"**:

- **Background runs**: a candidate is *added as a device* only if it is inside an allowed
  subnet. Empty list ⇒ background discovery cannot be enabled (validation in the settings API
  and UI).
- **Seeds are always added and read**, inside or outside the allowed subnets (the user typed
  them).
- **Route next-hops outside the allowed subnets** (router loopbacks, management addresses,
  transit links) are SNMP-probed with the configured credentials. If they answer, their
  neighbour tables are read so the spread continues, but they are **not added** as devices.
  They count toward the hop limit. If they don't answer SNMP, they are dropped (no ping/TCP).
- **ARP neighbours outside the allowed subnets** are dropped (ARP entries are hosts, not
  routers). Neighbours of an unadded transit router must still be inside the allowed subnets
  to be added.
- A run records "read, not added" transit routers in its job `note` (count plus IPs) so the
  user can see where the spread went and widen the allowed subnets if they want them listed.
- **Manual jobs**: targets and seeds the user typed are always scanned. Neighbours (arp/route)
  are limited to allowed subnets **when the list is non-empty**; when empty, current behaviour
  (any neighbour) is kept. *(Builder note: this is my call to keep manual scans backward
  compatible.)*

### 3. Probing a candidate

1. SNMP: each selected credential in order, 1.2 s timeout, 0 retries (as today, `probe()`).
2. If no SNMP answer: reachability, using a **discovery-only option set** on
   `checkReachability` in `services/reachability.ts` (the 60 s poller keeps today's single
   ping and port list, so its cycle time is unchanged):
   - ICMP: up to **3 attempts**, stopping at the first reply (each ≤ 1 s).
   - TCP fallback on an extended port list: today's ports plus `3389, 5985, 9100, 515, 631,
     554, 8443, 23`. A refused connection still counts as alive (as today).
3. If alive or source is `arp`, and the candidate passes the filter ⇒ add (policy option 1).
   ARP-only candidates that don't answer are added with `status: 'unknown'` (as today).
4. A non-SNMP device already in the DB keeps its record but is upgraded to SNMP-managed if it
   now answers SNMP. SNMP devices that only ping get `snmp_reachable: false` (as today).

**IPs already in the database are not fully re-probed in background runs:**

- Known SNMP devices are hop-0 table sources in passive runs. Their stored credential is used
  and they get no probe (the poller already tracks their status).
- Known non-SNMP devices get an SNMP-only retry (no ping/TCP) **in active runs only**, so a
  device that later enables SNMP, or matches a newly added credential, is upgraded to
  SNMP-managed (as today's code does). Passive runs skip them.
- Manual jobs probe everything they are given, as today.

### 4. Reading neighbour tables (SNMP responders)

Walk, with the device's credential and the normal timeout (1.5 s, 1 retry):

| Table | Column OID | Index → IPv4 |
|---|---|---|
| ipNetToMediaPhysAddress (legacy ARP) | `1.3.6.1.2.1.4.22.1.2` | `ifIndex.a.b.c.d` (current code) |
| ipNetToPhysicalPhysAddress (RFC 4293 ARP) | `1.3.6.1.2.1.4.35.1.4` | `ifIndex.addrType(1).len(4).a.b.c.d` |
| ipRouteNextHop (legacy routes) | `1.3.6.1.2.1.4.21.1.7` | value = next-hop IPv4 |
| inetCidrRouteNextHop (RFC 4292 routes) | `1.3.6.1.2.1.4.24.7.1.7` | value = next-hop (InetAddress, 4 bytes for IPv4) |

- Read both ARP tables and merge (MAC from whichever has it). Read both route tables; take
  unique unicast next-hops that are not `0.0.0.0` and not the device's own address.
- Route next-hops become `route` candidates (they are usually routers, which is where the
  spread comes from). Route **destinations** are not swept.
- MACs found update `mac_address` on existing devices where null (as today).
- Parsing follows the RFC formats above and is defensive: malformed or non-IPv4 rows are
  skipped, and an empty walk is skipped cleanly. It is verified against the demo simulators.
  The check against a real router or L3 switch is a step the user runs after delivery (or the
  user supplies `snmpwalk` output of the four tables for a unit-test fixture).

### 5. Reverse DNS

- After a device is upserted, if DNS is enabled in settings, do a PTR lookup
  (`node:dns/promises` `Resolver` with a ~1 s timeout and 1 try). The resolver uses the
  optional `dns_servers` setting (for example the LAN's AD DNS) when set, otherwise the host's
  resolver. Inside Docker the host's resolver may not know private PTR zones, so the settings
  UI hints at this. Store it in a new
  `devices.dns_name` column. No forward-confirmation check.
- `hostname` for non-SNMP devices is set from `dns_name` when `hostname` is null. SNMP
  `sysName` keeps priority for SNMP devices.
- Frontend `deviceName()` (`utils/format.ts`) order becomes
  `display_name → hostname → sys_name → dns_name → ip`. Device list search includes `dns_name`.
- DNS failures are silent (no error on the job).

### 6. Background runs

A new `services/discoveryScheduler.ts`, started from `index.ts` next to `startPoller()`,
stopped in `shutdown`. Gated by a new env flag `ENABLE_BACKGROUND_DISCOVERY` (default true);
the on/off switches in the DB settings control whether runs actually happen. Settings are
re-read on every tick, so changes apply without a restart.

- **Passive run** (every `passive_interval_min`, default 15): hop-0 candidates are all devices
  with `snmp_enabled = true`, a credential, and `snmp_reachable` not false. Their neighbour
  tables are read and the normal pipeline runs from hop 1 (so recursion continues up to
  `max_hops` beyond known devices). Known devices' tables are read with concurrency 8.
- **Active run** (every `active_interval_min`, default 120): sweeps `scan_ranges` plus seeds as
  hop 0, then spreads.
- A run of a kind is skipped (logged) if the previous run of the same kind is still going.
  Passive and active may overlap; the per-run de-dup plus `upsertDeviceByIp`'s unique-violation
  retry already handle concurrent upserts of the same IP.
- Background runs use **half of `DISCOVERY_CONCURRENCY`** for probing so the poller keeps
  headroom (anti-goal). *(Builder may tune; must not starve the poller.)*
- First passive run starts ~1 minute after boot; first active run one interval after boot.
- "Run now" buttons trigger a run immediately (still subject to the skip-if-running rule).
- New devices found in background runs get the same first poll as manual jobs.

Every background run is recorded as a `DiscoveryJob` row with a `trigger` so the existing
job history and results UI show it. To avoid noise:
- background runs record `DiscoveryResult` rows **only for new devices** (and devices whose
  SNMP state changed); manual jobs record everything as today;
- keep only the latest 200 background job rows (pruned at the end of each run).

### 7. Data model changes (one new migration)

`discovery_settings` — single row (`id = 1`, created by migration/seed):

| column | type | default |
|---|---|---|
| passive_enabled | boolean | false |
| passive_interval_min | int (≥ 5) | 15 |
| active_enabled | boolean | false |
| active_interval_min | int (≥ 30) | 120 |
| allowed_subnets | text[] (CIDRs) | `{}` |
| scan_ranges | text[] (CIDR / range / IP, same syntax as job targets) | `{}` |
| seed_ips | text[] | `{}` |
| credential_ids | int[] (order = try order; empty = all profiles by id) | `{}` |
| max_hops | int (0–5) | 3 |
| resolve_dns | boolean | true |
| dns_servers | text[] (IPv4) | `{}` (empty = host resolver) |
| excluded_ranges | text[] (CIDR / range / IP) | `{}` |
| last_passive_at, last_active_at | timestamptz null | |
| updated_at, updated_by | timestamptz, uuid null | |

`discovery_jobs` — add `trigger text default 'manual'` (`manual | passive | active`),
`seeds text[] default '{}'`, `max_hops int default 3`, and optional `note text`.
`created_by` stays null for background runs. The "max 2 running" check in `POST /jobs`
counts only `trigger = 'manual'`.

`devices` — add `dns_name text null`. `discovered_via` gains `route` and `seed`.

`discovery_ignored_ips` — `ip inet primary key`, `reason text` (`deleted` | `manual`),
`device_label text null` (name at deletion time, for the UI), `created_at`, `created_by uuid null`.
The existing device delete route (`routes/devices.ts`) inserts a row in the same transaction
as the delete. Typing the IP as a target or seed in a manual job scans it anyway and, if it is
found, removes the ignore row.

### 8. API

- `GET /api/discovery/settings` — `discovery:read`. Returns settings plus `nextPassiveAt`,
  `nextActiveAt`, and whether each loop is currently running.
- `PUT /api/discovery/settings` — new permission **`discovery:configure`** (added to the
  catalogue and to the default admin role). Validates CIDRs and ranges with existing
  `utils/cidr.ts`; `scan_ranges` must expand to ≤ `DISCOVERY_MAX_HOSTS`; enabling either loop
  requires ≥ 1 allowed subnet and ≥ 1 readable credential. Writes an audit entry.
- `POST /api/discovery/settings/run` `{ kind: 'passive' | 'active' }` — `discovery:run`.
- `GET /api/discovery/ignored` — `discovery:read`. Lists ignored IPs.
- `POST /api/discovery/ignored` `{ ip, reason? }` and `DELETE /api/discovery/ignored/:ip` —
  `discovery:configure`, audited.
- `DELETE /api/devices/:id` — unchanged permission; now also records the IP as ignored.
- `POST /api/discovery/jobs` gains optional `seeds: string[]` and `maxHops: number (0–5)`;
  `harvestArp` keeps its meaning as "read neighbour tables" (now ARP + routes).
- `GET /api/discovery/jobs` gains optional `?trigger=` filter and returns `trigger`.

### 9. UI

Discovery page (`pages/discovery.vue`):
- New **Automatic discovery** card above "New scan": two switches (passive / active) with
  intervals, allowed subnets textarea, scan ranges textarea, seed IPs textarea, credential
  order (reuse the existing credential picker), max hops, DNS toggle, last/next run per loop,
  "Run now" buttons, Save. Validation errors shown inline. Read-only for users without
  `discovery:configure`.
- The same card has an **Excluded ranges** textarea and an **Ignored IPs** list (IP, name at
  deletion, date, "Stop ignoring" button).
- The device delete confirmation says the IP will be ignored by automatic discovery and can
  be un-ignored from the Discovery page.
- Job details show the "read, not added" transit routers from `note`.
- **New scan** form gains a seeds textarea and max hops.
- **Scan history** shows a trigger badge (Manual / Passive / Active) and a filter.

Device list (`pages/devices/index.vue`):
- New **Source** filter: All / SNMP / Non-SNMP (ping, ARP, route). Show `dns_name` in the
  name column fallback and in search.

### 10. Testing

- Add **vitest** to the backend (my call; no framework exists) for pure logic: ARP/route
  index parsing for all four tables, candidate filter (allowed subnets, excluded ranges),
  BFS hop limiting and de-dup (with a fake SNMP reader), settings validation.
- Integration check with the demo profile: set allowed subnet `172.30.0.0/24`, seed
  `172.30.0.11`, no scan ranges; a passive/active run must find all three simulators and the
  API container itself via ARP.
- Manual check on the user's real network: seeds = core router/L3 switch, allowed subnets =
  their LAN ranges; compare device count with the earlier 10–12.

## Decided by the user

- Approach B (continuous, NetXMS-style).
- Auto-add policy option 1: add everything found inside allowed subnets, label non-SNMP devices.
- Outside the allowed subnets: read but don't add (seeds always added; transit routers read only).
- Deleted devices stay deleted (ignored-IP list) plus an excluded-ranges setting.

## Calls I made (correct me)

- Known devices are not fully re-probed in background runs; non-SNMP ones get an SNMP-only
  retry in active runs and are upgraded if they answer.
- Harder probing (3 pings, more ports) is discovery-only; the poller is unchanged.
- Optional `dns_servers` setting for PTR lookups.
- Transit routers that don't answer SNMP are dropped (no ping/TCP).
- A manual scan of an ignored IP removes it from the ignored list if it is found.

- Manual scans respect allowed subnets for neighbours only when the list is non-empty.
- Background runs use half the discovery concurrency.
- Background jobs record results only for new/changed devices; keep last 200 background jobs.
- New `discovery:configure` permission for settings.
- PTR names stored without forward confirmation; `sysName` wins for SNMP devices.
- Extended TCP port list as above; 3 ping attempts.
- Both loops default **off** until the user sets allowed subnets.
- vitest for unit tests.

## Left to the builder

- Module layout of the refactor, exact concurrency numbers within the stated limits, UI
  layout details within the existing page style, OID index-parsing details (verify as noted),
  migration naming.
