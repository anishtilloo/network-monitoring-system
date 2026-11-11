<script setup lang="ts">
definePageMeta({ permission: 'roles:read' });
useHead({ title: 'Roles · EMS' });

const api = useApi();
const auth = useAuth();
const roles = ref<any[]>([]);
const catalog = ref<{ key: string; category: string; description: string }[]>([]);
const selectedId = ref<number | null>(null);
const draft = ref<Set<string>>(new Set());
const saving = ref(false);
const msg = ref('');

async function load() {
  const [r, c] = await Promise.all([api('/api/roles'), api('/api/roles/permissions')]);
  roles.value = r;
  catalog.value = c;
  if (!selectedId.value && r[0]) select(r[0]);
}
onMounted(load);

const selected = computed(() => roles.value.find((r) => r.id === selectedId.value));
const isAdminRole = computed(() => selected.value?.name === 'Administrator');
const editable = computed(() => auth.can('roles:write') && !isAdminRole.value);
const groups = computed(() => {
  const g: Record<string, typeof catalog.value> = {};
  for (const p of catalog.value) (g[p.category] ??= []).push(p);
  return g;
});
const dirty = computed(() => {
  const cur = new Set<string>(selected.value?.permissions ?? []);
  return cur.size !== draft.value.size || [...draft.value].some((p) => !cur.has(p));
});

function select(r: any) {
  selectedId.value = r.id;
  draft.value = new Set(r.permissions);
  msg.value = '';
}
function toggle(key: string) {
  if (!editable.value) return;
  const s = new Set(draft.value);
  s.has(key) ? s.delete(key) : s.add(key);
  // Writing implies reading
  if (s.has(key) && key.endsWith(':write')) s.add(key.replace(':write', ':read'));
  draft.value = s;
}
async function save() {
  saving.value = true;
  try {
    await api(`/api/roles/${selectedId.value}`, { method: 'PATCH', body: { permissions: [...draft.value] } });
    msg.value = 'Saved — changes apply to signed-in users immediately.';
    await load();
    select(roles.value.find((r) => r.id === selectedId.value));
    msg.value = 'Saved — changes apply to signed-in users immediately.';
  } catch (e) {
    msg.value = apiError(e);
  } finally {
    saving.value = false;
  }
}

const showNew = ref(false);
const newRole = reactive({ name: '', description: '' });
const newError = ref('');
async function createRole() {
  newError.value = '';
  try {
    const r = await api('/api/roles', { method: 'POST', body: { ...newRole, permissions: ['dashboard:read', 'devices:read'] } });
    showNew.value = false;
    Object.assign(newRole, { name: '', description: '' });
    await load();
    select(roles.value.find((x) => x.id === r.id));
  } catch (e) {
    newError.value = apiError(e);
  }
}
async function removeRole() {
  if (!selected.value || !confirm(`Delete role "${selected.value.name}"?`)) return;
  try {
    await api(`/api/roles/${selected.value.id}`, { method: 'DELETE' });
    selectedId.value = null;
    await load();
  } catch (e) {
    msg.value = apiError(e);
  }
}
</script>

<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h1>Roles &amp; access</h1>
        <p>Role-based access control. A user's permissions are the union of all of their roles.</p>
      </div>
      <button v-if="auth.can('roles:write')" class="btn primary" @click="showNew = true"><AppIcon name="plus" /> New role</button>
    </div>

    <div class="layout">
      <div class="card" style="padding: 6px">
        <button v-for="r in roles" :key="r.id" class="role" :class="{ on: r.id === selectedId }" @click="select(r)">
          <div class="row" style="justify-content: space-between">
            <strong>{{ r.name }}</strong>
            <span v-if="r.is_system" class="badge">system</span>
          </div>
          <div class="small muted">{{ r.permissions.length }} permissions · {{ r.user_count }} users</div>
        </button>
      </div>

      <div v-if="selected" class="card">
        <div class="card-head" style="padding-bottom: 12px; border-bottom: 1px solid var(--border)">
          <div>
            <h2 style="font-size: 17px">{{ selected.name }}</h2>
            <div class="small muted">{{ selected.description }}</div>
          </div>
          <div class="row">
            <span v-if="msg" class="small text-2">{{ msg }}</span>
            <button v-if="auth.can('roles:write') && !selected.is_system" class="btn danger sm" @click="removeRole"><AppIcon name="trash" /></button>
            <button v-if="editable" class="btn primary sm" :disabled="!dirty || saving" @click="save">Save changes</button>
          </div>
        </div>
        <div v-if="isAdminRole" class="small muted" style="padding: 12px 16px 0">The Administrator role always holds every permission.</div>
        <div class="card-body perms">
          <section v-for="(items, cat) in groups" :key="cat">
            <h4>{{ cat }}</h4>
            <label v-for="p in items" :key="p.key" class="perm" :class="{ disabled: !editable }">
              <input type="checkbox" :checked="draft.has(p.key)" :disabled="!editable" @change="toggle(p.key)" />
              <div>
                <div class="mono small">{{ p.key }}</div>
                <div class="small muted">{{ p.description }}</div>
              </div>
            </label>
          </section>
        </div>
      </div>
    </div>

    <AppModal v-model="showNew" title="New role">
      <form id="role-form" class="stack" style="gap: 14px" @submit.prevent="createRole">
        <label class="field">
          <span>Name</span>
          <input v-model="newRole.name" class="input" required placeholder="e.g. NOC Shift Lead" />
        </label>
        <label class="field">
          <span>Description</span>
          <input v-model="newRole.description" class="input" />
        </label>
        <span class="hint small muted">Starts with read-only dashboard &amp; device access; add permissions after creating.</span>
        <div v-if="newError" class="error-box">{{ newError }}</div>
      </form>
      <template #footer>
        <button class="btn" @click="showNew = false">Cancel</button>
        <button class="btn primary" form="role-form">Create</button>
      </template>
    </AppModal>
  </div>
</template>

<style scoped>
.layout {
  display: grid;
  grid-template-columns: 280px minmax(0, 1fr);
  gap: 16px;
  align-items: start;
}
.role {
  display: block;
  width: 100%;
  text-align: left;
  padding: 12px;
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text);
  font: inherit;
  cursor: pointer;
}
.role:hover {
  background: var(--surface-2);
}
.role.on {
  background: var(--accent-soft);
}
.perms {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
  gap: 20px;
}
.perms h4 {
  font-size: 12px;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--muted);
  margin-bottom: 8px;
}
.perm {
  display: flex;
  gap: 10px;
  align-items: flex-start;
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  cursor: pointer;
}
.perm:hover {
  background: var(--surface-2);
}
.perm.disabled {
  cursor: default;
}
.perm input {
  margin-top: 2px;
  accent-color: var(--accent);
}
@media (max-width: 860px) {
  .layout {
    grid-template-columns: 1fr;
  }
}
</style>
