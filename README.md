# EMS — Enterprise Network Monitoring

An admin platform for monitoring a network: it **discovers devices over SNMP**, polls them for **CPU, memory, bandwidth and latency**, shows everything on dashboards and a **location map**, and protects it all with **role-based access control**.

| Layer     | Tech                                                                  |
| --------- | --------------------------------------------------------------------- |
| UI        | Nuxt 4 (Vue 3, TypeScript), ECharts, Leaflet                          |
| API       | Express 5 + TypeScript, `net-snmp`, zod, JWT                          |
| Database  | PostgreSQL 16, accessed through Prisma 7 (`@prisma/adapter-pg`)         |
| Runtime   | Docker Compose (db, api, web + optional SNMP simulators)              |

```
 Browser ──► web (Nuxt/Nitro :3000) ──/api/**──► api (Express :4000) ──► Postgres
                                                     │
                                                     └── SNMP v1/v2c/v3 (UDP 161) ──► routers, switches, servers…
```

The browser only talks to the Nuxt server, which proxies `/api/**` to Express. No CORS, and the refresh-token cookie stays first-party and `httpOnly`.

---

## Quick start (Docker)

```bash
cp .env.example .env          # set JWT_ACCESS_SECRET / APP_ENCRYPTION_KEY (openssl rand -hex 32)
docker compose up -d --build
open http://localhost:3000    # admin@ems.local / Admin@12345 (from .env)
```

### Try it with simulated devices

```bash
docker compose --profile demo up -d --build
```

This adds three real `net-snmp` agents (`core-rtr-01`, `acc-sw-mum-01`, `app-srv-blr-01`) on `172.30.0.0/24`. They generate traffic and CPU bursts so the charts have something to show. Then in the UI:

1. **Discovery → SNMP credentials → Add**: v2c, community `public` (or v3 user `monitor`, SHA `monitorAuth123`, AES `monitorPriv123`).
2. **New scan**: target `172.30.0.0/24` → **Start discovery**.
3. Devices appear within seconds, linked to sites from their `sysLocation`. Open **Locations**, click **Place** on each site, then **Pick on map**.

### Only the database (for local development)

```bash
docker compose up -d db

cd backend  && npm install && npm run dev     # API on :4000 (migrates + seeds on boot; Node ≥ 20.19)
cd frontend && npm install && npm run dev     # UI on :3000, proxies /api to :4000
```

The backend loads `backend/.env` (see `backend/.env.example`), which points at the Docker Postgres on host port `5433` (`DB_PORT`). That avoids clashing with a Postgres already installed on your machine.

---

## Features

### Discovery (SNMP)
- Targets can be CIDR blocks (`10.0.0.0/24`), ranges (`10.0.0.10-10.0.0.80` or `10.0.0.10-80`) or single IPs. Up to `DISCOVERY_MAX_HOSTS` (4096) hosts per scan.
- **Credential profiles** for SNMP v1, v2c and **v3** (MD5/SHA/SHA-256/SHA-512 auth, DES/AES/AES-256 privacy). They are tried in the order you choose. Secrets are **AES-256-GCM encrypted at rest** and never sent back to the browser.
- Reads the system group (`sysName`, `sysDescr`, `sysObjectID`, `sysLocation`, `sysContact`, uptime) and classifies **vendor** (from the IANA enterprise number) and **device type** (router/switch/firewall/server/AP/printer/storage).
- **Neighbour harvesting**: reads the ARP and routing tables of every responding device (see *Neighbour tables* below) to find neighbours. New neighbour IPs are probed with SNMP too; hosts without SNMP are still added to inventory as *unmanaged*, with their MAC address.
- Runs in the background with bounded concurrency, live progress, and cancel. Every discovered device gets an immediate first poll.

#### Automatic (continuous) discovery
- **Seeds** are probed first, even outside the allowed ranges, and are always added. Set them on the Discovery page.
- **Neighbour tables**: both ARP tables (`ipNetToMediaTable`, `ipNetToPhysicalTable`) and both routing tables (`ipRouteTable`, `inetCidrRouteTable`) are read. The spread follows routers up to `max hops` (default 3). Route tables are read up to 10,000 rows and ARP tables up to 20,000 rows per device; the job note says when a table was cut short.
- **One device per router**: a router's own interface addresses (`ipAddrTable`, e.g. SVIs and loopbacks) are recognised and not added as separate devices.
- **Reachability**: up to 3 ping attempts, then extra TCP ports (RDP, WinRM, printers, cameras and similar). This applies to discovery only. The 60 s poller is unchanged.
- **Background runs**: passive every 15 min (reads neighbour tables only) and active every 120 min (re-sweeps the **Scan ranges** list). Both are **off until you save settings** with at least one allowed subnet and one readable credential. Set `ENABLE_BACKGROUND_DISCOVERY=false` to disable them entirely.
- **Allowed subnets**: inside them, everything found is added, including ping-only and ARP-only devices. Outside them, routers are read for their neighbours but not added. A large allowed subnet such as `10.0.0.0/8` is only a filter and is never expanded.
- **Excluded ranges** are skipped everywhere, except IPs you type individually as a manual-scan target or seed. IPs that come from a CIDR or range target are still skipped, and so are ignored IPs.
- **Ignored IPs**: deleting a device puts its IP on the ignored list, and it is not re-added until you click **Stop ignoring** on the Discovery page, or type that single IP as a manual-scan target or seed (finding it removes it from the list).
- **Names**: reverse DNS names fill in hostnames, with optional DNS servers.
- **Permission** `discovery:configure` controls who can change these settings and the ignored list. Administrator has it automatically. On an existing install, grant it to the Network Operator role by hand in Admin -> Roles.

#### Checking it on a real network
1. Set the seeds to your core router / L3 switch, and the allowed subnets to your LAN ranges. Scan ranges are optional for passive runs but needed for active sweeps. Save.
2. Run a passive discovery.
3. Compare the device count with the earlier 10-12.
4. If a router's ARP or route tables come back empty, capture these two walks and keep the output for a parser fixture:
   - `snmpwalk -v2c -c <community> <router> 1.3.6.1.2.1.4.35.1.4`
   - `snmpwalk -v2c -c <community> <router> 1.3.6.1.2.1.4.24.7.1.7`

### Monitoring
Every device is polled every `POLL_INTERVAL_SECONDS`:

| Metric      | Sources, in order of preference |
| ----------- | ------------------------------- |
| CPU %       | HOST-RESOURCES `hrProcessorLoad` → UCD `ssCpuIdle` → Cisco `cpmCPUTotal1minRev` → UCD raw tick counters (delta between polls) |
| Memory      | UCD `memTotalReal/memAvailReal` (excludes buffers/cache) → `hrStorageRam` → Cisco memory pools |
| Bandwidth   | IF-MIB 64-bit `ifHCIn/OutOctets` (falls back to 32-bit). Rates come from counter deltas, with wrap and reset handling |
| Latency     | SNMP round-trip time of the system-group GET |
| Availability| Device is marked **down** when it stops answering |

Time series go to `device_metrics` and `interface_metrics` and are pruned after `METRICS_RETENTION_DAYS`. The API buckets them with `date_bin` for the 1h / 6h / 24h / 7d / 30d ranges.

### UI
- **Overview**: KPI tiles, network throughput, fleet CPU/memory, status donut, device-type breakdown, top talkers, highest CPU/memory, active issues (down / CPU ≥ 85% / memory ≥ 90%), and a site map. Refreshes every 30 s.
- **Devices**: filterable inventory with utilisation bars. The **device page** shows CPU/memory, bandwidth and latency charts, an interface table with per-interface traffic history, and SNMP system info.
- **Locations**: Leaflet map. Pins are coloured by health and sized by device count. Sites are created automatically from `sysLocation`; place them by clicking the map.
- **Discovery**: scans, credential profiles with a connectivity **Test** button, and scan results.
- **Admin**: users, roles with a permission matrix, and an audit log.

### Security & RBAC
- Short-lived JWT access token (memory only) plus a rotating refresh token in an `httpOnly`, `SameSite=strict` cookie. **Reuse of a rotated refresh token revokes the whole session family.**
- Permissions are loaded from the DB on every request, so role changes and deactivations take effect immediately.
- Passwords are hashed with bcrypt (cost 12). Login is rate-limited and requests use helmet headers.
- Safeguards: you can't delete or deactivate yourself, and the last active Administrator can't be removed.
- Every sign-in and change goes to the **audit log**, with user, IP and details.

| Permission            | Administrator | Network Operator | Viewer |
| --------------------- | :-: | :-: | :-: |
| `dashboard:read`      | ✓ | ✓ | ✓ |
| `devices:read`        | ✓ | ✓ | ✓ |
| `devices:write`       | ✓ | ✓ |   |
| `devices:delete`      | ✓ |   |   |
| `metrics:read`        | ✓ | ✓ | ✓ |
| `discovery:read`      | ✓ | ✓ | ✓ |
| `discovery:run`       | ✓ | ✓ |   |
| `credentials:manage`  | ✓ | ✓ |   |
| `locations:read`      | ✓ | ✓ | ✓ |
| `locations:write`     | ✓ | ✓ |   |
| `users:read` / `users:write` | ✓ |   |   |
| `roles:read` / `roles:write` | ✓ |   |   |
| `audit:read`          | ✓ |   |   |

Custom roles can be created in **Roles & access**. Permissions are defined in one place: `backend/src/rbac/permissions.ts`.

---

## API

All routes are under `/api` and need `Authorization: Bearer <token>` (except login/refresh/logout/health).

| Method | Path | Permission |
| ------ | ---- | ---------- |
| POST | `/auth/login`, `/auth/refresh`, `/auth/logout` | — |
| GET | `/auth/me` · POST `/auth/change-password` | signed in |
| GET | `/dashboard/summary`, `/dashboard/timeseries?range=1h` | `dashboard:read` |
| GET | `/devices?search=&status=&type=&locationId=` · `/devices/:id` | `devices:read` |
| POST / PATCH | `/devices` · `/devices/:id` · POST `/devices/:id/poll` | `devices:write` |
| DELETE | `/devices/:id` | `devices:delete` |
| GET | `/devices/:id/metrics?range=` · `/devices/:id/interfaces/:ifId/metrics?range=` | `metrics:read` |
| GET | `/discovery/jobs` · `/discovery/jobs/:id` · `/discovery/credentials` | `discovery:read` |
| POST | `/discovery/jobs` · `/discovery/jobs/:id/cancel` · `/discovery/credentials/:id/test` | `discovery:run` |
| POST / PUT / DELETE | `/discovery/credentials[/:id]` | `credentials:manage` |
| GET · POST/PATCH/DELETE | `/locations` | `locations:read` · `locations:write` |
| GET · POST/PATCH/DELETE | `/users` | `users:read` · `users:write` |
| GET · POST/PATCH/DELETE | `/roles`, `/roles/permissions` | `roles:read` · `roles:write` |
| GET | `/audit?action=&user=&limit=&offset=` | `audit:read` |

---

## Configuration (`.env`)

| Variable | Default | Notes |
| -------- | ------- | ----- |
| `JWT_ACCESS_SECRET` | — (required) | Signs access tokens |
| `APP_ENCRYPTION_KEY` | — (required) | Encrypts SNMP secrets. **Don't change it after saving credentials.** |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | `admin@ems.local` / `Admin@12345` | First admin, created only on an empty DB |
| `PUBLIC_URL` | `http://localhost:3000` | Allowed CORS origin |
| `COOKIE_SECURE` | `false` | Set `true` behind HTTPS |
| `POLL_INTERVAL_SECONDS` | `60` | Minimum 10 |
| `METRICS_RETENTION_DAYS` | `30` | |
| `DISCOVERY_CONCURRENCY` | `64` | Parallel SNMP probes per scan |

API-only extras: `SNMP_TIMEOUT_MS` (1500), `SNMP_RETRIES` (1), `POLL_CONCURRENCY` (16), `DISCOVERY_MAX_HOSTS` (4096), `ENABLE_POLLER`, `RUN_MIGRATIONS`.

## Network notes

- The API container sends SNMP over UDP 161 through Docker's normal outbound NAT, so it can reach devices on your LAN. This includes Docker Desktop on macOS. Make sure device ACLs allow the **Docker host's IP**.
- On Linux you can use `network_mode: host` on the `api` service if devices only accept SNMP from specific addresses.
- Database migrations live in `backend/prisma/migrations` and are applied with `prisma migrate deploy` on API start (`RUN_MIGRATIONS`). Prisma takes an advisory lock, so this is safe with several replicas. A database created before the move to Prisma is baselined automatically on first boot.

## Database (Prisma)

`backend/prisma/schema.prisma` is the source of truth for the schema. Model fields use the column names (snake_case), so API responses match the tables. The generated client is written to `backend/src/generated/prisma`, which is git-ignored. `npm run dev`, `build` and `typecheck` regenerate it.

```bash
cd backend
# edit prisma/schema.prisma, then create and apply a migration against your dev DB:
npm run db:migrate -- --name add_device_tags
npm run db:studio            # browse data
```

All queries go through the Prisma client. The only raw SQL is in `src/db/timeseries.ts`, where the metric charts use Postgres `date_bin` bucketing. Prisma's query API has no equivalent for it, and those queries still use bound parameters.

## Project layout

```
backend/   Express API — routes/, services/ (discovery, poller, snmp/), rbac/, db/ (Prisma client, migrate/seed), prisma/ (schema, migrations)
frontend/  Nuxt 4 app — app/pages, app/components, server/api/[...path].ts (proxy)
snmp-sim/  net-snmp agent image used by the `demo` profile
docker-compose.yml, .env.example
```

## Ideas for next steps

SNMP traps receiver · alert rules with email/Slack notifications · LLDP/CDP topology map · TimescaleDB for long retention · SSO (OIDC) · per-site RBAC scoping.
