<script setup lang="ts">
import type { NuxtError } from '#app';
const props = defineProps<{ error: NuxtError }>();
</script>

<template>
  <div style="min-height: 100vh; display: grid; place-items: center; padding: 16px">
    <div class="card" style="padding: 28px; max-width: 420px; text-align: center">
      <div class="mono" style="font-size: 40px; color: var(--accent); font-weight: 500">{{ props.error.statusCode }}</div>
      <h1 style="font-size: 18px; margin: 6px 0 8px">{{ props.error.statusMessage || 'Something went wrong' }}</h1>
      <button class="btn primary" @click="clearError({ redirect: '/' })">Back to EMS</button>
    </div>
  </div>
</template>
