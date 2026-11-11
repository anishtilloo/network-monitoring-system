<script setup lang="ts">
definePageMeta({ permission: 'users:read' });
useHead({ title: 'Users · EMS' });

const api = useApi();
const auth = useAuth();
const users = ref<any[]>([]);
const roles = ref<any[]>([]);

async function load() {
  const [u, r] = await Promise.all([api('/api/users'), auth.can('roles:read') ? api('/api/roles') : Promise.resolve([])]);
  users.value = u;
  roles.value = r;
}
onMounted(load);

const show = ref(false);
const editingId = ref<string | null>(null);
const form = reactive({ name: '', email: '', password: '', roleIds: [] as number[], isActive: true });
const error = ref('');

function openNew() {
  editingId.value = null;
  Object.assign(form, { name: '', email: '', password: '', roleIds: [], isActive: true });
  error.value = '';
  show.value = true;
}
function openEdit(u: any) {
  editingId.value = u.id;
  Object.assign(form, { name: u.name, email: u.email, password: '', roleIds: u.roles.map((r: any) => r.id), isActive: u.is_active });
  error.value = '';
  show.value = true;
}
async function save() {
  error.value = '';
  try {
    if (editingId.value) {
      await api(`/api/users/${editingId.value}`, {
        method: 'PATCH',
        body: { name: form.name, roleIds: form.roleIds, isActive: form.isActive, password: form.password || undefined },
      });
    } else {
      await api('/api/users', { method: 'POST', body: { ...form } });
    }
    show.value = false;
    await load();
  } catch (e) {
    error.value = apiError(e);
  }
}
async function remove(u: any) {
  if (!confirm(`Delete ${u.email}? Consider deactivating instead to keep their audit history readable.`)) return;
  try {
    await api(`/api/users/${u.id}`, { method: 'DELETE' });
    await load();
  } catch (e) {
    alert(apiError(e));
  }
}
</script>

<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h1>Users</h1>
        <p>People who can sign in, and the roles that decide what they can see and change.</p>
      </div>
      <button v-if="auth.can('users:write')" class="btn primary" @click="openNew"><AppIcon name="plus" /> Invite user</button>
    </div>

    <div class="card table-wrap">
      <table class="table">
        <thead>
          <tr>
            <th>User</th>
            <th>Roles</th>
            <th>Status</th>
            <th>Last sign-in</th>
            <th>Created</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="u in users" :key="u.id">
            <td>
              <div style="font-weight: 500">{{ u.name }} <span v-if="u.id === auth.user.value?.id" class="badge accent">you</span></div>
              <div class="small muted">{{ u.email }}</div>
            </td>
            <td>
              <div class="row" style="gap: 4px; flex-wrap: wrap">
                <span v-for="r in u.roles" :key="r.id" class="badge">{{ r.name }}</span>
              </div>
            </td>
            <td><span class="badge" :class="u.is_active ? 'ok' : ''">{{ u.is_active ? 'Active' : 'Disabled' }}</span></td>
            <td class="small text-2">{{ timeAgo(u.last_login_at) }}</td>
            <td class="small text-2">{{ formatDateTime(u.created_at) }}</td>
            <td class="r">
              <template v-if="auth.can('users:write')">
                <button class="btn ghost sm" @click="openEdit(u)"><AppIcon name="edit" /></button>
                <button v-if="u.id !== auth.user.value?.id" class="btn ghost sm" @click="remove(u)"><AppIcon name="trash" /></button>
              </template>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <AppModal v-model="show" :title="editingId ? 'Edit user' : 'Invite user'">
      <form id="user-form" class="form-grid" @submit.prevent="save">
        <label class="field">
          <span>Full name</span>
          <input v-model="form.name" class="input" required />
        </label>
        <label class="field">
          <span>Email</span>
          <input v-model="form.email" class="input" type="email" required :disabled="!!editingId" />
        </label>
        <label class="field full">
          <span>{{ editingId ? 'Reset password' : 'Initial password' }}</span>
          <input v-model="form.password" class="input" type="password" minlength="8" :required="!editingId" autocomplete="new-password" :placeholder="editingId ? 'Leave blank to keep current' : 'At least 8 characters'" />
        </label>
        <div class="field full">
          <span>Roles</span>
          <label v-for="r in roles" :key="r.id" class="check role">
            <input v-model="form.roleIds" type="checkbox" :value="r.id" />
            <div>
              <div>{{ r.name }}</div>
              <div class="small muted">{{ r.description }}</div>
            </div>
          </label>
        </div>
        <label class="check full">
          <input v-model="form.isActive" type="checkbox" :disabled="editingId === auth.user.value?.id" /> Account active
        </label>
        <div v-if="error" class="error-box full">{{ error }}</div>
      </form>
      <template #footer>
        <button class="btn" @click="show = false">Cancel</button>
        <button class="btn primary" form="user-form" :disabled="!form.roleIds.length">Save</button>
      </template>
    </AppModal>
  </div>
</template>

<style scoped>
.role {
  align-items: flex-start;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
}
.role input {
  margin-top: 3px;
}
</style>
