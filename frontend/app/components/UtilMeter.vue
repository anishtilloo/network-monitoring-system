<script setup lang="ts">
defineProps<{ value: number | null | undefined }>();
</script>

<template>
  <div class="meter">
    <div class="track"><div class="fill" :style="{ width: (value ?? 0) + '%', background: levelColor(value) }" /></div>
    <span class="v">{{ value == null ? '—' : Math.round(value) + '%' }}</span>
  </div>
</template>
