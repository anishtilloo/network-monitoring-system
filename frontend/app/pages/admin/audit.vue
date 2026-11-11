<script setup lang="ts">
definePageMeta({ permission: 'audit:read' });
useHead({ title: 'Audit log · EMS' });

const api = useApi();
const items = ref<any[]>([]);
const total = ref(0);
const page = ref(0);
const action = ref('');
const user = ref('');
const PAGE = 50;

async function load() {
  const qs = new URLSearchParams({ limit: String(PAGE), offset: String(page.value * PAGE) });
  if (action.value) qs.set('action', action.value);
  if (user.value) qs.set('user', user.value);
  const r = await api(`/api/audit?${qs}`);
  items.value = r.items;
  total.value = r.total;
}
onMounted(load);
watch([action, user], () => {
  page.value = 0;
  load();
});
watch(page, load);

const tone = (a: string) => (a.includes('delete') || a.includes('failed') ? 'crit' : a.includes('create') || a.includes('start') ? 'ok' : '');
</script>

<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h1>Audit log</h1>
        <p>Every sign-in and change, with who made it and from where.</p>
      </div>
      <div class="row">
        <select v-model="action" class="select" style="width: 170px">
          <option value="">All actions</option>
          <option value="auth.">Authentication</option>
          <option value="device.">Devices</option>
          <option value="discovery.">Discovery</option>
          <option value="credential.">Credentials</option>
          <option value="location.">Locations</option>
          <option value="user.">Users</option>
          <option value="role.">Roles</option>
        </select>
        <input v-model.lazy="user" class="input" style="width: 200px" placeholder="Filter by email" />
      </div>
    </div>

    <div class="card table-wrap">
      <table class="table">
        <thead>
          <tr>
            <th>Time</th>
            <th>User</th>
            <th>Action</th>
            <th>Target</th>
            <th>Details</th>
            <th>IP</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="a in items" :key="a.id">
            <td class="small" style="white-space: nowrap">{{ formatDateTime(a.created_at) }}</td>
            <td class="small">{{ a.user_email ?? 'system' }}</td>
            <td><span class="badge mono" :class="tone(a.action)">{{ a.action }}</span></td>
            <td class="small text-2">{{ a.entity }}<span v-if="a.entity_id" class="mono muted"> {{ String(a.entity_id).slice(0, 8) }}</span></td>
            <td class="mono small muted truncate" style="max-width: 360px" :title="a.details ? JSON.stringify(a.details) : ''">
              {{ a.details ? JSON.stringify(a.details) : '' }}
            </td>
            <td class="mono small muted">{{ a.ip }}</td>
          </tr>
        </tbody>
      </table>
      <div v-if="!items.length" class="empty"><strong>No entries</strong></div>
      <div class="row" style="justify-content: space-between; padding: 12px 16px; border-top: 1px solid var(--border)">
        <span class="small muted">{{ total }} entries</span>
        <div class="row">
          <button class="btn sm" :disabled="page === 0" @click="page--">Previous</button>
          <span class="small text-2 num">Page {{ page + 1 }} of {{ Math.max(1, Math.ceil(total / PAGE)) }}</span>
          <button class="btn sm" :disabled="(page + 1) * PAGE >= total" @click="page++">Next</button>
        </div>
      </div>
    </div>
  </div>
</template>
