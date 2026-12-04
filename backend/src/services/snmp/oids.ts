// Standard MIB-II / HOST-RESOURCES / UCD / IF-MIB OIDs used by discovery and polling.
export const OID = {
  // SNMPv2-MIB system group
  sysDescr: '1.3.6.1.2.1.1.1.0',
  sysObjectID: '1.3.6.1.2.1.1.2.0',
  sysUpTime: '1.3.6.1.2.1.1.3.0',
  sysContact: '1.3.6.1.2.1.1.4.0',
  sysName: '1.3.6.1.2.1.1.5.0',
  sysLocation: '1.3.6.1.2.1.1.6.0',
  sysServices: '1.3.6.1.2.1.1.7.0',

  // IF-MIB ifTable columns
  ifDescr: '1.3.6.1.2.1.2.2.1.2',
  ifType: '1.3.6.1.2.1.2.2.1.3',
  ifSpeed: '1.3.6.1.2.1.2.2.1.5',
  ifPhysAddress: '1.3.6.1.2.1.2.2.1.6',
  ifAdminStatus: '1.3.6.1.2.1.2.2.1.7',
  ifOperStatus: '1.3.6.1.2.1.2.2.1.8',
  ifInOctets: '1.3.6.1.2.1.2.2.1.10',
  ifInErrors: '1.3.6.1.2.1.2.2.1.14',
  ifOutOctets: '1.3.6.1.2.1.2.2.1.16',
  ifOutErrors: '1.3.6.1.2.1.2.2.1.20',
  // IF-MIB ifXTable columns (64-bit counters)
  ifName: '1.3.6.1.2.1.31.1.1.1.1',
  ifHCInOctets: '1.3.6.1.2.1.31.1.1.1.6',
  ifHCOutOctets: '1.3.6.1.2.1.31.1.1.1.10',
  ifHighSpeed: '1.3.6.1.2.1.31.1.1.1.15',
  ifAlias: '1.3.6.1.2.1.31.1.1.1.18',

  // HOST-RESOURCES-MIB
  hrProcessorLoad: '1.3.6.1.2.1.25.3.3.1.2',
  hrStorageType: '1.3.6.1.2.1.25.2.3.1.2',
  hrStorageAllocationUnits: '1.3.6.1.2.1.25.2.3.1.4',
  hrStorageSize: '1.3.6.1.2.1.25.2.3.1.5',
  hrStorageUsed: '1.3.6.1.2.1.25.2.3.1.6',
  hrStorageRam: '1.3.6.1.2.1.25.2.1.2',

  // UCD-SNMP-MIB (net-snmp on Linux/BSD)
  ssCpuIdle: '1.3.6.1.4.1.2021.11.11.0',
  ssCpuRawBase: '1.3.6.1.4.1.2021.11', // .50 user .51 nice .52 system .53 idle .54 wait .55 kernel .56 irq .61 softirq .64 steal
  memTotalReal: '1.3.6.1.4.1.2021.4.5.0',
  memAvailReal: '1.3.6.1.4.1.2021.4.6.0',
  memBuffer: '1.3.6.1.4.1.2021.4.14.0',
  memCached: '1.3.6.1.4.1.2021.4.15.0',

  // CISCO-PROCESS-MIB / CISCO-MEMORY-POOL-MIB
  cpmCPUTotal1minRev: '1.3.6.1.4.1.9.9.109.1.1.1.1.7',
  ciscoMemoryPoolUsed: '1.3.6.1.4.1.9.9.48.1.1.1.5',
  ciscoMemoryPoolFree: '1.3.6.1.4.1.9.9.48.1.1.1.6',

  // IP-MIB ARP cache (index: ifIndex.a.b.c.d -> MAC)
  ipAdEntAddr: '1.3.6.1.2.1.4.20.1.1', // the device's own IPv4 addresses (index = address)
  ipNetToMediaPhysAddress: '1.3.6.1.2.1.4.22.1.2',
  ipNetToPhysicalPhysAddress: '1.3.6.1.2.1.4.35.1.4',
  ipRouteNextHop: '1.3.6.1.2.1.4.21.1.7',
  inetCidrRouteNextHop: '1.3.6.1.2.1.4.24.7.1.7',
} as const;

/** IANA enterprise numbers -> vendor name (prefix 1.3.6.1.4.1.<n>) */
export const ENTERPRISES: Record<string, string> = {
  '2': 'IBM',
  '9': 'Cisco',
  '11': 'HP',
  '171': 'D-Link',
  '311': 'Microsoft',
  '674': 'Dell',
  '1588': 'Brocade',
  '1916': 'Extreme Networks',
  '2011': 'Huawei',
  '2636': 'Juniper',
  '3375': 'F5',
  '4526': 'Netgear',
  '6486': 'Alcatel-Lucent',
  '6876': 'VMware',
  '8072': 'Net-SNMP',
  '11863': 'TP-Link',
  '12356': 'Fortinet',
  '14179': 'Cisco (Wireless)',
  '14988': 'MikroTik',
  '25461': 'Palo Alto Networks',
  '25506': 'HPE / H3C',
  '30065': 'Arista',
  '41112': 'Ubiquiti',
  '47196': 'Aruba',
};

export const IF_OPER_STATUS: Record<number, string> = {
  1: 'up',
  2: 'down',
  3: 'testing',
  4: 'unknown',
  5: 'dormant',
  6: 'notPresent',
  7: 'lowerLayerDown',
};
