/**
 * Single source of truth for permissions. Synced into the `permissions` table on boot.
 * Routes guard themselves with `requirePermission(P.DEVICES_WRITE)` etc.
 */
export const P = {
  DASHBOARD_READ: 'dashboard:read',
  DEVICES_READ: 'devices:read',
  DEVICES_WRITE: 'devices:write',
  DEVICES_DELETE: 'devices:delete',
  METRICS_READ: 'metrics:read',
  DISCOVERY_READ: 'discovery:read',
  DISCOVERY_RUN: 'discovery:run',
  DISCOVERY_CONFIGURE: 'discovery:configure',
  CREDENTIALS_MANAGE: 'credentials:manage',
  LOCATIONS_READ: 'locations:read',
  LOCATIONS_WRITE: 'locations:write',
  USERS_READ: 'users:read',
  USERS_WRITE: 'users:write',
  ROLES_READ: 'roles:read',
  ROLES_WRITE: 'roles:write',
  AUDIT_READ: 'audit:read',
} as const;

export type Permission = (typeof P)[keyof typeof P];

export const PERMISSION_CATALOG: { key: Permission; category: string; description: string }[] = [
  { key: P.DASHBOARD_READ, category: 'Monitoring', description: 'View the network overview dashboard' },
  { key: P.DEVICES_READ, category: 'Devices', description: 'View devices and interfaces' },
  { key: P.DEVICES_WRITE, category: 'Devices', description: 'Add / edit devices and trigger polls' },
  { key: P.DEVICES_DELETE, category: 'Devices', description: 'Delete devices' },
  { key: P.METRICS_READ, category: 'Monitoring', description: 'View CPU, memory and bandwidth history' },
  { key: P.DISCOVERY_READ, category: 'Discovery', description: 'View discovery jobs and results' },
  { key: P.DISCOVERY_RUN, category: 'Discovery', description: 'Start and cancel SNMP discovery scans' },
  { key: P.DISCOVERY_CONFIGURE, category: 'Discovery', description: 'Change automatic discovery settings and ignored IPs' },
  { key: P.CREDENTIALS_MANAGE, category: 'Discovery', description: 'Manage SNMP credential profiles' },
  { key: P.LOCATIONS_READ, category: 'Locations', description: 'View sites and the location map' },
  { key: P.LOCATIONS_WRITE, category: 'Locations', description: 'Create / edit / delete sites' },
  { key: P.USERS_READ, category: 'Administration', description: 'View users' },
  { key: P.USERS_WRITE, category: 'Administration', description: 'Create / edit / deactivate users' },
  { key: P.ROLES_READ, category: 'Administration', description: 'View roles and permissions' },
  { key: P.ROLES_WRITE, category: 'Administration', description: 'Create / edit / delete roles' },
  { key: P.AUDIT_READ, category: 'Administration', description: 'View the audit log' },
];

const ALL = PERMISSION_CATALOG.map((p) => p.key);

export const DEFAULT_ROLES: { name: string; description: string; permissions: Permission[] }[] = [
  {
    name: 'Administrator',
    description: 'Full access to every feature, including users and roles',
    permissions: ALL,
  },
  {
    name: 'Network Operator',
    description: 'Runs discovery, manages devices and sites; no user administration',
    permissions: [
      P.DASHBOARD_READ,
      P.DEVICES_READ,
      P.DEVICES_WRITE,
      P.METRICS_READ,
      P.DISCOVERY_READ,
      P.DISCOVERY_RUN,
      P.DISCOVERY_CONFIGURE,
      P.CREDENTIALS_MANAGE,
      P.LOCATIONS_READ,
      P.LOCATIONS_WRITE,
    ],
  },
  {
    name: 'Viewer',
    description: 'Read-only access to dashboards, devices and the map',
    permissions: [P.DASHBOARD_READ, P.DEVICES_READ, P.METRICS_READ, P.DISCOVERY_READ, P.LOCATIONS_READ],
  },
];
