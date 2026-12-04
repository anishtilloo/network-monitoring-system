-- Continuous (NetXMS-style) network discovery: settings singleton, ignored IPs,
-- job trigger/seeds/hops/note and reverse-DNS name on devices.
CREATE TABLE discovery_settings (
  id                   INTEGER     PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  passive_enabled      BOOLEAN     NOT NULL DEFAULT FALSE,
  passive_interval_min INTEGER     NOT NULL DEFAULT 15  CHECK (passive_interval_min >= 5),
  active_enabled       BOOLEAN     NOT NULL DEFAULT FALSE,
  active_interval_min  INTEGER     NOT NULL DEFAULT 120 CHECK (active_interval_min >= 30),
  allowed_subnets      TEXT[]      NOT NULL DEFAULT '{}',
  scan_ranges          TEXT[]      NOT NULL DEFAULT '{}',
  seed_ips             TEXT[]      NOT NULL DEFAULT '{}',
  excluded_ranges      TEXT[]      NOT NULL DEFAULT '{}',
  credential_ids       INTEGER[]   NOT NULL DEFAULT '{}',
  max_hops             INTEGER     NOT NULL DEFAULT 3   CHECK (max_hops BETWEEN 0 AND 5),
  resolve_dns          BOOLEAN     NOT NULL DEFAULT TRUE,
  dns_servers          TEXT[]      NOT NULL DEFAULT '{}',
  last_passive_at      TIMESTAMPTZ,
  last_active_at       TIMESTAMPTZ,
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by           UUID
);
INSERT INTO discovery_settings (id) VALUES (1) ON CONFLICT DO NOTHING;

CREATE TABLE discovery_ignored_ips (
  ip           INET        PRIMARY KEY,
  reason       TEXT        NOT NULL DEFAULT 'deleted',
  device_label TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by   UUID
);

ALTER TABLE discovery_jobs ADD COLUMN trigger  TEXT    NOT NULL DEFAULT 'manual'
  CHECK (trigger IN ('manual','passive','active'));
ALTER TABLE discovery_jobs ADD COLUMN seeds    TEXT[]  NOT NULL DEFAULT '{}';
ALTER TABLE discovery_jobs ADD COLUMN max_hops INTEGER NOT NULL DEFAULT 3
  CHECK (max_hops BETWEEN 0 AND 5);
ALTER TABLE discovery_jobs ADD COLUMN note     TEXT;

ALTER TABLE devices ADD COLUMN dns_name TEXT;
