-- Reachability (ping/TCP) is tracked separately from SNMP so a device that is online
-- but does not speak SNMP is shown as "up" instead of "down".
ALTER TABLE devices ADD COLUMN snmp_reachable BOOLEAN;          -- NULL = not tried, FALSE = online but SNMP silent
ALTER TABLE devices ADD COLUMN reach_method   TEXT;             -- icmp | tcp | snmp
ALTER TABLE discovery_jobs ADD COLUMN ping_sweep BOOLEAN NOT NULL DEFAULT TRUE;
