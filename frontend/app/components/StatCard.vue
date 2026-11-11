<script setup lang="ts">
defineProps<{ label: string; value: string | number; sub?: string; tone?: 'ok' | 'warn' | 'crit' | 'accent'; pct?: number | null }>();
</script>

<template>
  <div class="card stat">
    <div class="label">{{ label }}</div>
    <div class="value num" :class="tone">{{ value }}</div>
    <div v-if="pct != null" class="bar"><div :style="{ width: Math.min(100, pct) + '%', background: levelColor(pct) }" /></div>
    <div v-if="sub || $slots.default" class="sub"><slot>{{ sub }}</slot></div>
  </div>
</template>

<style scoped>
.stat {
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.label {
  font-size: 12px;
  color: var(--muted);
  font-weight: 500;
}
.value {
  font-size: 26px;
  font-weight: 600;
  letter-spacing: -0.02em;
  line-height: 1.1;
}
.value.ok {
  color: var(--ok);
}
.value.warn {
  color: var(--warn);
}
.value.crit {
  color: var(--crit);
}
.value.accent {
  color: var(--accent);
}
.sub {
  font-size: 12px;
  color: var(--text-2);
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
}
.bar {
  height: 4px;
  border-radius: 2px;
  background: var(--surface-3);
  overflow: hidden;
}
.bar > div {
  height: 100%;
  border-radius: 2px;
  transition: width 0.4s;
}
</style>
