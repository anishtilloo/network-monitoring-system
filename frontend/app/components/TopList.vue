<script setup lang="ts">
const props = defineProps<{
  items: { id: string; name: string; ip: string; value: number }[];
  kind: 'pct' | 'bps';
}>();
const max = computed(() => (props.kind === 'pct' ? 100 : Math.max(1, ...props.items.map((i) => Number(i.value)))));
</script>

<template>
  <div v-if="items.length" class="list">
    <NuxtLink v-for="i in items" :key="i.id" :to="`/devices/${i.id}`" class="item">
      <div class="row" style="justify-content: space-between">
        <span class="truncate">{{ i.name }} <span class="mono muted small">{{ i.ip }}</span></span>
        <span class="num" style="font-weight: 600">{{ kind === 'pct' ? formatPct(i.value) : formatBps(i.value) }}</span>
      </div>
      <div class="track">
        <div
          :style="{
            width: (Number(i.value) / max) * 100 + '%',
            background: kind === 'pct' ? levelColor(i.value) : 'linear-gradient(90deg, var(--rx), var(--tx))',
          }"
        />
      </div>
    </NuxtLink>
  </div>
  <div v-else class="empty"><strong>Nothing to show</strong>No polled devices yet.</div>
</template>

<style scoped>
.list {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.item {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  border-radius: var(--radius-sm);
  font-size: 13px;
}
.item:hover {
  background: var(--surface-2);
}
.track {
  height: 5px;
  border-radius: 3px;
  background: var(--surface-3);
  overflow: hidden;
}
.track > div {
  height: 100%;
  border-radius: 3px;
}
</style>
