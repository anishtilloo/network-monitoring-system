<script setup lang="ts">
const open = defineModel<boolean>({ default: false });
defineProps<{ title: string; width?: string }>();
const onKey = (e: KeyboardEvent) => e.key === 'Escape' && (open.value = false);
onMounted(() => window.addEventListener('keydown', onKey));
onBeforeUnmount(() => window.removeEventListener('keydown', onKey));
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="overlay" @mousedown.self="open = false">
      <div class="modal card" :style="{ maxWidth: width ?? '560px' }" role="dialog" :aria-label="title">
        <header>
          <h2>{{ title }}</h2>
          <button class="btn ghost sm" aria-label="Close" @click="open = false"><AppIcon name="x" /></button>
        </header>
        <div class="body"><slot /></div>
        <footer v-if="$slots.footer"><slot name="footer" /></footer>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.overlay {
  position: fixed;
  inset: 0;
  z-index: 1000;
  background: rgba(3, 6, 10, 0.7);
  backdrop-filter: blur(2px);
  display: grid;
  place-items: center;
  padding: 16px;
}
.modal {
  width: 100%;
  max-height: calc(100vh - 32px);
  display: flex;
  flex-direction: column;
  background: var(--surface);
}
header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 16px 18px 0;
}
header h2 {
  font-size: 16px;
}
.body {
  padding: 16px 18px;
  overflow-y: auto;
}
footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 12px 18px 16px;
  border-top: 1px solid var(--border);
}
</style>
