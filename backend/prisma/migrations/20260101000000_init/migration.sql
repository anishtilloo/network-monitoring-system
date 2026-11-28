-- ============================================================
-- Enterprise Monitoring System - initial schema
-- ============================================================
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ---------- RBAC ----------
CREATE TABLE permissions (
  key          TEXT PRIMARY KEY,               -- e.g. devices:read
  description  TEXT NOT NULL,
  category     TEXT NOT NULL
);

CREATE TABLE roles (
  id           SERIAL PRIMARY KEY,
  name         TEXT NOT NULL UNIQUE,
  description  TEXT NOT NULL DEFAULT '',
  is_system    BOOLEAN NOT NULL DEFAULT FALSE,  -- system roles cannot be deleted/renamed
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE role_permissions (
  role_id        INT  NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  permission_key TEXT NOT NULL REFERENCES permissions(key) ON DELETE CASCADE,
  PRIMARY KEY (role_id, permission_key)
);

CREATE TABLE users (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email          TEXT NOT NULL UNIQUE,
  name           TEXT NOT NULL,
  password_hash  TEXT NOT NULL,
  is_active      BOOLEAN NOT NULL DEFAULT TRUE,
  last_login_at  TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE user_roles (
  user_id  UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role_id  INT  NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, role_id)
);

CREATE TABLE refresh_tokens (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash  TEXT NOT NULL UNIQUE,
  expires_at  TIMESTAMPTZ NOT NULL,
  revoked_at  TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_refresh_tokens_user ON refresh_tokens(user_id);

CREATE TABLE audit_logs (
  id          BIGSERIAL PRIMARY KEY,
  user_id     UUID REFERENCES users(id) ON DELETE SET NULL,
  user_email  TEXT,
  action      TEXT NOT NULL,          -- e.g. device.create
  entity      TEXT,
  entity_id   TEXT,
  details     JSONB,
  ip          TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_audit_created ON audit_logs(created_at DESC);

-- ---------- Locations ----------
CREATE TABLE locations (
  id          SERIAL PRIMARY KEY,
  name        TEXT NOT NULL UNIQUE,
  address     TEXT NOT NULL DEFAULT '',
  latitude    DOUBLE PRECISION,
  longitude   DOUBLE PRECISION,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------- SNMP credential profiles ----------
CREATE TABLE snmp_credentials (
  id          SERIAL PRIMARY KEY,
  name        TEXT NOT NULL UNIQUE,
  version     TEXT NOT NULL CHECK (version IN ('1','2c','3')),
  port        INT  NOT NULL DEFAULT 161,
  -- encrypted JSON blob: { community } for v1/v2c, { username, level, authProtocol, authKey, privProtocol, privKey } for v3
  secret_enc  TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------- Devices ----------
CREATE TABLE devices (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ip              INET NOT NULL UNIQUE,
  hostname        TEXT,
  display_name    TEXT,
  sys_name        TEXT,
  sys_descr       TEXT,
  sys_object_id   TEXT,
  sys_contact     TEXT,
  sys_location    TEXT,
  vendor          TEXT,
  device_type     TEXT NOT NULL DEFAULT 'unknown', -- router, switch, firewall, server, printer, ap, unknown
  mac_address     TEXT,
  snmp_enabled    BOOLEAN NOT NULL DEFAULT TRUE,   -- false = seen only via ARP/manual, not polled
  credential_id   INT REFERENCES snmp_credentials(id) ON DELETE SET NULL,
  location_id     INT REFERENCES locations(id) ON DELETE SET NULL,
  status          TEXT NOT NULL DEFAULT 'unknown' CHECK (status IN ('up','down','unknown')),
  uptime_seconds  BIGINT,
  cpu_pct         REAL,
  mem_pct         REAL,
  rx_bps          DOUBLE PRECISION,
  tx_bps          DOUBLE PRECISION,
  latency_ms      REAL,
  last_polled_at  TIMESTAMPTZ,
  last_seen_at    TIMESTAMPTZ,
  discovered_via  TEXT NOT NULL DEFAULT 'manual',  -- manual | snmp-scan | arp
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_devices_location ON devices(location_id);
CREATE INDEX idx_devices_status ON devices(status);

CREATE TABLE interfaces (
  id               BIGSERIAL PRIMARY KEY,
  device_id        UUID NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  if_index         INT  NOT NULL,
  name             TEXT,
  descr            TEXT,
  alias            TEXT,
  mac_address      TEXT,
  speed_bps        BIGINT,
  admin_status     TEXT,
  oper_status      TEXT,
  in_bps           DOUBLE PRECISION,
  out_bps          DOUBLE PRECISION,
  -- last raw counters, used to compute rates between polls
  last_in_octets   NUMERIC,
  last_out_octets  NUMERIC,
  last_counter_hc  BOOLEAN,
  last_counter_at  TIMESTAMPTZ,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (device_id, if_index)
);

-- ---------- Time-series metrics ----------
CREATE TABLE device_metrics (
  device_id        UUID NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  ts               TIMESTAMPTZ NOT NULL,
  cpu_pct          REAL,
  mem_pct          REAL,
  mem_used_bytes   BIGINT,
  mem_total_bytes  BIGINT,
  rx_bps           DOUBLE PRECISION,
  tx_bps           DOUBLE PRECISION,
  latency_ms       REAL,
  up               BOOLEAN NOT NULL,
  PRIMARY KEY (device_id, ts)
);
CREATE INDEX idx_device_metrics_ts ON device_metrics USING BRIN (ts);

CREATE TABLE interface_metrics (
  interface_id  BIGINT NOT NULL REFERENCES interfaces(id) ON DELETE CASCADE,
  ts            TIMESTAMPTZ NOT NULL,
  in_bps        DOUBLE PRECISION,
  out_bps       DOUBLE PRECISION,
  in_errors     BIGINT,
  out_errors    BIGINT,
  PRIMARY KEY (interface_id, ts)
);
CREATE INDEX idx_interface_metrics_ts ON interface_metrics USING BRIN (ts);

-- ---------- Discovery ----------
CREATE TABLE discovery_jobs (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  targets         TEXT[] NOT NULL,           -- CIDRs / ranges / single IPs
  credential_ids  INT[] NOT NULL,
  harvest_arp     BOOLEAN NOT NULL DEFAULT TRUE,
  status          TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','completed','failed','cancelled')),
  total_hosts     INT NOT NULL DEFAULT 0,
  scanned_hosts   INT NOT NULL DEFAULT 0,
  found_devices   INT NOT NULL DEFAULT 0,
  new_devices     INT NOT NULL DEFAULT 0,
  error           TEXT,
  created_by      UUID REFERENCES users(id) ON DELETE SET NULL,
  started_at      TIMESTAMPTZ,
  finished_at     TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE discovery_results (
  id          BIGSERIAL PRIMARY KEY,
  job_id      UUID NOT NULL REFERENCES discovery_jobs(id) ON DELETE CASCADE,
  ip          INET NOT NULL,
  device_id   UUID REFERENCES devices(id) ON DELETE SET NULL,
  responded   BOOLEAN NOT NULL,
  is_new      BOOLEAN NOT NULL DEFAULT FALSE,
  source      TEXT NOT NULL,              -- snmp | arp
  sys_name    TEXT,
  sys_descr   TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_discovery_results_job ON discovery_results(job_id);
