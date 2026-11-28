<script setup lang="ts">
/**
 * Up/down comes from reachability (ping/TCP); SNMP is an extra.
 *  - managed=false        -> monitored by ping only
 *  - snmpReachable=false  -> online, but SNMP isn't answering
 */
const props = defineProps<{ status: string; managed?: boolean; snmpReachable?: boolean | null }>();
const cls = computed(() => {
  if (props.status === 'down') return 'crit';
  if (props.status === 'up') return props.managed !== false && props.snmpReachable === false ? 'warn' : 'ok';
  return '';
});
const label = computed(() => {
  if (props.status === 'down') return 'Down';
  if (props.status === 'up') {
    if (props.managed === false) return 'Up · ping only';
    if (props.snmpReachable === false) return 'Up · no SNMP';
    return 'Up';
  }
  return props.managed === false ? 'Unmanaged' : 'Unknown';
});
const title = computed(() =>
  props.managed !== false && props.snmpReachable === false
    ? 'The device answers ping/TCP but not SNMP: SNMP is off on the device, the credential is wrong, or UDP 161 is blocked'
    : props.managed === false && props.status !== 'unknown'
      ? 'No SNMP credential: status comes from ping / TCP only'
      : undefined,
);
</script>

<template>
  <span class="badge" :class="cls" :title="title"><span class="dot" :class="status" />{{ label }}</span>
</template>
