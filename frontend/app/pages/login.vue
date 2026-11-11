<script setup lang="ts">
definePageMeta({ layout: 'blank', public: true });
const auth = useAuth();
const route = useRoute();
const email = ref('');
const password = ref('');
const error = ref('');
const busy = ref(false);

async function submit() {
  error.value = '';
  busy.value = true;
  try {
    await auth.login(email.value, password.value);
    const next = typeof route.query.next === 'string' && route.query.next.startsWith('/') ? route.query.next : null;
    await navigateTo(next ?? (auth.can('dashboard:read') ? '/' : '/devices'));
  } catch (e) {
    error.value = apiError(e);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="wrap">
    <div class="bg" aria-hidden="true">
      <svg viewBox="0 0 600 600">
        <circle v-for="r in [60, 120, 180, 240, 300]" :key="r" cx="300" cy="300" :r="r" fill="none" stroke="var(--accent)" :stroke-opacity="0.18 - r / 2500" />
        <line x1="300" y1="300" x2="520" y2="140" stroke="var(--accent)" stroke-opacity=".35" stroke-width="1.5" />
        <circle cx="430" cy="210" r="4" fill="var(--accent)" />
        <circle cx="190" cy="380" r="3" fill="var(--rx)" />
        <circle cx="360" cy="460" r="3" fill="var(--tx)" />
        <circle cx="160" cy="200" r="3" fill="var(--accent)" fill-opacity=".6" />
      </svg>
    </div>
    <form class="card panel" @submit.prevent="submit">
      <div class="row" style="gap: 12px; margin-bottom: 22px">
        <svg viewBox="0 0 32 32" width="36" height="36" aria-hidden="true">
          <circle cx="16" cy="16" r="4" fill="var(--accent)" />
          <circle cx="16" cy="16" r="9" fill="none" stroke="var(--accent)" stroke-opacity=".55" stroke-width="2" />
          <circle cx="16" cy="16" r="13.5" fill="none" stroke="var(--accent)" stroke-opacity=".22" stroke-width="1.5" />
        </svg>
        <div>
          <h1 style="font-size: 19px">Sign in to EMS</h1>
          <div class="muted small">Enterprise network monitoring</div>
        </div>
      </div>
      <div class="stack" style="gap: 14px">
        <label class="field">
          <span>Email</span>
          <input v-model="email" class="input" type="email" autocomplete="username" required autofocus />
        </label>
        <label class="field">
          <span>Password</span>
          <input v-model="password" class="input" type="password" autocomplete="current-password" required />
        </label>
        <div v-if="error" class="error-box">{{ error }}</div>
        <button class="btn primary" style="height: 38px; justify-content: center" :disabled="busy">
          <span v-if="busy" class="spinner" />
          {{ busy ? 'Signing in…' : 'Sign in' }}
        </button>
      </div>
    </form>
  </div>
</template>

<style scoped>
.wrap {
  min-height: 100vh;
  display: grid;
  place-items: center;
  padding: 16px;
  position: relative;
  overflow: hidden;
}
.bg {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  pointer-events: none;
}
.bg svg {
  width: min(900px, 140vw);
  height: auto;
}
.panel {
  position: relative;
  width: 100%;
  max-width: 380px;
  padding: 28px;
  background: rgba(17, 23, 31, 0.92);
  backdrop-filter: blur(6px);
}
</style>
