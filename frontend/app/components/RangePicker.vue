<script setup lang="ts">
const model = defineModel<string>({ default: '1h' });
const ranges = ['1h', '6h', '24h', '7d', '30d'];
</script>

<template>
  <div class="seg" role="group" aria-label="Time range">
    <button v-for="r in ranges" :key="r" :class="{ on: model === r }" @click="model = r">{{ r }}</button>
  </div>
</template>
