<script setup lang="ts">
const props = defineProps<{ status: string; managed?: boolean }>();
const cls = computed(() => (props.managed === false ? '' : props.status === 'up' ? 'ok' : props.status === 'down' ? 'crit' : ''));
const label = computed(() => (props.managed === false ? 'Unmanaged' : props.status === 'up' ? 'Up' : props.status === 'down' ? 'Down' : 'Unknown'));
</script>

<template>
  <span class="badge" :class="cls"><span class="dot" :class="managed === false ? '' : status" />{{ label }}</span>
</template>
