<script setup lang="ts">
const auth = useAuth();
const route = useRoute();

const nav = computed(() =>
  [
    {
      group: 'Monitor',
      items: [
        { to: '/', label: 'Overview', icon: 'overview', perm: 'dashboard:read' },
        { to: '/devices', label: 'Devices', icon: 'devices', perm: 'devices:read' },
        { to: '/map', label: 'Locations', icon: 'map', perm: 'locations:read' },
      ],
    },
    {
      group: 'Network',
      items: [{ to: '/discovery', label: 'Discovery', icon: 'radar', perm: 'discovery:read' }],
    },
    {
      group: 'Administration',
      items: [
        { to: '/admin/users', label: 'Users', icon: 'users', perm: 'users:read' },
        { to: '/admin/roles', label: 'Roles & access', icon: 'shield', perm: 'roles:read' },
        { to: '/admin/audit', label: 'Audit log', icon: 'log', perm: 'audit:read' },
      ],
    },
  ]
    .map((g) => ({ ...g, items: g.items.filter((i) => auth.can(i.perm)) }))
    .filter((g) => g.items.length),
);

const isActive = (to: string) => (to === '/' ? route.path === '/' : route.path.startsWith(to));
const initials = computed(() =>
  (auth.user.value?.name ?? '?')
    .split(/\s+/)
    .map((s) => s[0])
    .slice(0, 2)
    .join('')
    .toUpperCase(),
);
const menuOpen = ref(false);
</script>

<template>
  <div class="shell">
    <aside class="side">
      <NuxtLink to="/" class="brand">
        <svg viewBox="0 0 32 32" width="28" height="28" aria-hidden="true">
          <circle cx="16" cy="16" r="4" fill="var(--accent)" />
          <circle cx="16" cy="16" r="9" fill="none" stroke="var(--accent)" stroke-opacity=".55" stroke-width="2" />
          <circle cx="16" cy="16" r="13.5" fill="none" stroke="var(--accent)" stroke-opacity=".22" stroke-width="1.5" />
        </svg>
        <div>
          <strong>EMS</strong>
          <span>Network Monitor</span>
        </div>
      </NuxtLink>

      <nav>
        <div v-for="g in nav" :key="g.group" class="nav-group">
          <div class="nav-label">{{ g.group }}</div>
          <NuxtLink v-for="i in g.items" :key="i.to" :to="i.to" class="nav-item" :class="{ on: isActive(i.to) }">
            <AppIcon :name="i.icon" :size="17" />
            <span>{{ i.label }}</span>
          </NuxtLink>
        </div>
      </nav>

      <div class="me" @click="menuOpen = !menuOpen">
        <div class="avatar">{{ initials }}</div>
        <div class="grow" style="min-width: 0">
          <div class="truncate" style="font-weight: 500">{{ auth.user.value?.name }}</div>
          <div class="truncate small muted">{{ auth.user.value?.roles.join(', ') || 'No role' }}</div>
        </div>
        <button class="btn ghost sm" title="Sign out" @click.stop="auth.logout()">
          <AppIcon name="logout" />
        </button>
      </div>
    </aside>
    <main class="main">
      <slot />
    </main>
  </div>
</template>

<style scoped>
.shell {
  display: grid;
  grid-template-columns: 236px minmax(0, 1fr);
  min-height: 100vh;
}
.side {
  position: sticky;
  top: 0;
  height: 100vh;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 18px 12px 12px;
  border-right: 1px solid var(--border);
  background: linear-gradient(180deg, #0d1219, #0a0e13);
}
.brand {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 2px 8px 18px;
}
.brand strong {
  display: block;
  font-size: 15px;
  letter-spacing: 0.08em;
}
.brand span {
  display: block;
  font-size: 11.5px;
  color: var(--muted);
}
nav {
  flex: 1;
  overflow-y: auto;
}
.nav-group + .nav-group {
  margin-top: 18px;
}
.nav-label {
  padding: 0 10px 6px;
  font-size: 10.5px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.1em;
  color: var(--muted);
}
.nav-item {
  display: flex;
  align-items: center;
  gap: 10px;
  height: 36px;
  padding: 0 10px;
  border-radius: var(--radius-sm);
  color: var(--text-2);
  font-weight: 500;
  position: relative;
}
.nav-item:hover {
  background: var(--surface-2);
  color: var(--text);
}
.nav-item.on {
  background: var(--accent-soft);
  color: var(--accent);
}
.nav-item.on::before {
  content: '';
  position: absolute;
  left: -12px;
  top: 8px;
  bottom: 8px;
  width: 3px;
  border-radius: 0 3px 3px 0;
  background: var(--accent);
}
.me {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px;
  border-radius: var(--radius);
  background: var(--surface);
  border: 1px solid var(--border);
}
.avatar {
  width: 32px;
  height: 32px;
  border-radius: 50%;
  display: grid;
  place-items: center;
  font-size: 12px;
  font-weight: 600;
  background: var(--surface-3);
  color: var(--accent);
  flex: none;
}
.main {
  min-width: 0;
}
@media (max-width: 860px) {
  .shell {
    grid-template-columns: 1fr;
  }
  .side {
    position: static;
    height: auto;
    flex-direction: row;
    flex-wrap: wrap;
    align-items: center;
    padding: 10px 16px;
    border-right: 0;
    border-bottom: 1px solid var(--border);
  }
  .brand {
    padding: 0;
  }
  nav {
    display: flex;
    gap: 4px;
    flex-basis: 100%;
    overflow-x: auto;
    order: 3;
  }
  .nav-group {
    display: flex;
    gap: 4px;
  }
  .nav-group + .nav-group {
    margin-top: 0;
  }
  .nav-label {
    display: none;
  }
  .nav-item.on::before {
    display: none;
  }
  .me {
    margin-left: auto;
    padding: 6px 8px;
  }
}
</style>
