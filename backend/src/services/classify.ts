import { ENTERPRISES } from './snmp/oids.js';

export type DeviceType = 'router' | 'switch' | 'firewall' | 'server' | 'access-point' | 'printer' | 'storage' | 'unknown';

const FIREWALL_VENDORS = new Set(['Fortinet', 'Palo Alto Networks']);

/** Best-effort vendor + device type from the SNMP system group. */
export function classifyDevice(sys: { sysDescr: string | null; sysObjectID: string | null; sysServices: number | null }): {
  vendor: string | null;
  type: DeviceType;
} {
  const oid = sys.sysObjectID ?? '';
  const ent = oid.startsWith('1.3.6.1.4.1.') ? oid.split('.')[6] : undefined;
  let vendor = ent ? (ENTERPRISES[ent] ?? `Enterprise ${ent}`) : null;
  const d = (sys.sysDescr ?? '').toLowerCase();

  if (vendor === 'Net-SNMP') {
    vendor = d.includes('linux') ? 'Linux (net-snmp)' : d.includes('freebsd') ? 'FreeBSD (net-snmp)' : 'Net-SNMP';
  }

  let type: DeviceType = 'unknown';
  if (/firewall|fortigate|\basa\b|pan-os|srx|pfsense|opnsense/.test(d) || (vendor && FIREWALL_VENDORS.has(vendor))) type = 'firewall';
  else if (/printer|laserjet|jetdirect|officejet|xerox|ricoh|kyocera/.test(d)) type = 'printer';
  else if (/access point|wireless|\bwap\b|aironet|unifi ap|\bap\d/.test(d)) type = 'access-point';
  else if (/switch|catalyst|procurve|nexus|ex\d{4}|\bs\d{4}\b/.test(d)) type = 'switch';
  else if (/router|ios xr|ios-xe|routeros|junos|edgeos|\bisr\b|asr\d/.test(d)) type = 'router';
  else if (/\bnas\b|synology|qnap|netapp|storage/.test(d)) type = 'storage';
  else if (/linux|windows|freebsd|ubuntu|debian|centos|red hat|vmware esxi|darwin/.test(d)) type = 'server';
  else if (sys.sysServices != null) {
    // sysServices bitmask: 2=datalink(L2), 4=internet(L3), 64=applications(L7)
    if (sys.sysServices & 64) type = 'server';
    else if (sys.sysServices & 4) type = 'router';
    else if (sys.sysServices & 2) type = 'switch';
  }
  return { vendor, type };
}
