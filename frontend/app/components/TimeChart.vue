<script setup lang="ts">
/**
 * Time-series chart. `series` items pick a value from each point by `key`.
 * `kind` decides axis formatting: bps (bandwidth), pct (0-100) or ms.
 */
interface SeriesDef {
  key: string;
  name: string;
  color: string;
  area?: boolean;
}
const props = defineProps<{
  points: Record<string, any>[];
  series: SeriesDef[];
  kind: 'bps' | 'pct' | 'ms';
  height?: number;
}>();

const fmt = (v: number) =>
  props.kind === 'bps' ? formatBps(v, 0) : props.kind === 'pct' ? `${Math.round(v)}%` : `${Math.round(v)} ms`;

const hasData = computed(() => props.points.some((p) => props.series.some((s) => p[s.key] != null)));

const option = computed(() => ({
  ...baseAxes(props.kind === 'pct' ? (v) => `${Number(v).toFixed(0)}%` : fmt, { yMax: props.kind === 'pct' ? 100 : undefined }),
  series: props.series.map((s) =>
    lineSeries(
      s.name,
      s.color,
      props.points.map((p) => [p.t, p[s.key] == null ? null : Number(p[s.key])]),
      s.area ?? true,
    ),
  ),
  animationDuration: 400,
}));
</script>

<template>
  <ClientOnly>
    <VChart v-if="hasData" :option="option" autoresize :style="{ height: (height ?? 260) + 'px' }" />
    <div v-else class="empty" :style="{ height: (height ?? 260) + 'px', display: 'grid', placeItems: 'center' }">
      <div><strong>No data</strong>{{ points.length ? 'This device is not reporting these metrics.' : 'Metrics appear after the first two polls.' }}</div>
    </div>
  </ClientOnly>
</template>
