<script setup lang="ts">
definePageMeta({ permission: 'devices:read' });
useHead({ title: 'Devices · EMS' });

const api = useApi();
const auth = useAuth();
const route = useRoute();
const router = useRouter();

const devices = ref<any[]>([]);
const locations = ref<any[]>([]);
const credentials = ref<any[]>([]);
const loading = ref(true);

const filters = reactive({
  search: (route.query.search as string) ?? '',
  status: (route.query.status as string) ?? '',
  type: (route.query.type as string) ?? '',
  locationId: (route.query.locationId as string) ?? '',
  source: (route.query.source as string) ?? '',
});

async function load() {
  const { source, ...rest } = filters;
  const params = new URLSearchParams(Object.entries(rest).filter(([, v]) => v) as [string, string][]);
  if (source === 'snmp') params.set('managed', 'true');
  else if (source === 'non-snmp') params.set('managed', 'false');
  const qs = params.toString();
  devices.value = await api(`/api/devices${qs ? '?' + qs : ''}`);
  loading.value = false;
}
let debounce: ReturnType<typeof setTimeout>;
watch(
  filters,
  () => {
    clearTimeout(debounce);
    debounce = setTimeout(() => {
      router.replace({ query: Object.fromEntries(Object.entries(filters).filter(([, v]) => v)) });
      load();
    }, 250);
  },
  { deep: true },
);

let timer: ReturnType<typeof setInterval>;
onMounted(async () => {
  load();
  if (auth.can('locations:read')) locations.value = await api('/api/locations');
  if (auth.can('discovery:read')) credentials.value = await api('/api/discovery/credentials');
  timer = setInterval(load, 30_000);
});
onBeforeUnmount(() => clearInterval(timer));

const counts = computed(() => ({
  up: devices.value.filter((d) => d.status === 'up').length,
  down: devices.value.filter((d) => d.status === 'down').length,
}));

// ---------- add device ----------
const showAdd = ref(false);
const form = reactive({ ip: '', displayName: '', credentialId: '' as any, locationId: '' as any, deviceType: '' });
const formError = ref('');
const saving = ref(false);
async function addDevice() {
  formError.value = '';
  saving.value = true;
  try {
    const d = await api('/api/devices', {
      method: 'POST',
      body: {
        ip: form.ip.trim(),
        displayName: form.displayName || undefined,
        credentialId: form.credentialId ? Number(form.credentialId) : null,
        locationId: form.locationId ? Number(form.locationId) : null,
        deviceType: form.deviceType || undefined,
      },
    });
    showAdd.value = false;
    Object.assign(form, { ip: '', displayName: '', credentialId: '', locationId: '', deviceType: '' });
    await navigateTo(`/devices/${d.id}`);
  } catch (e) {
    formError.value = apiError(e);
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h1>Devices</h1>
        <p>
          {{ devices.length }} shown · <span style="color: var(--ok)">{{ counts.up }} up</span>
          <template v-if="counts.down"> · <span style="color: var(--crit)">{{ counts.down }} down</span></template>
        </p>
      </div>
      <div class="row">
        <NuxtLink v-if="auth.can('discovery:run')" to="/discovery" class="btn"><AppIcon name="radar" /> Discover</NuxtLink>
        <button v-if="auth.can('devices:write')" class="btn primary" @click="showAdd = true"><AppIcon name="plus" /> Add device</button>
      </div>
    </div>

    <div class="card">
      <div class="filters">
        <div class="search">
          <AppIcon name="search" />
          <input v-model="filters.search" class="input" placeholder="Search IP, hostname, vendor, MAC…" />
        </div>
        <select v-model="filters.status" class="select">
          <option value="">All statuses</option>
          <option value="up">Up</option>
          <option value="down">Down</option>
          <option value="unknown">Unknown</option>
        </select>
        <select v-model="filters.type" class="select">
          <option value="">All types</option>
          <option v-for="(label, k) in DEVICE_TYPE_LABEL" :key="k" :value="k">{{ label }}</option>
        </select>
        <select v-model="filters.source" class="select">
          <option value="">All sources</option>
          <option value="snmp">SNMP</option>
          <option value="non-snmp">Non-SNMP</option>
        </select>
        <select v-if="locations.length" v-model="filters.locationId" class="select">
          <option value="">All locations</option>
          <option v-for="l in locations" :key="l.id" :value="String(l.id)">{{ l.name }}</option>
        </select>
      </div>

      <div class="table-wrap">
        <table class="table">
          <thead>
            <tr>
              <th>Device</th>
              <th>Status</th>
              <th>Type</th>
              <th>Location</th>
              <th style="width: 150px">CPU</th>
              <th style="width: 150px">Memory</th>
              <th class="r">In / Out</th>
              <th class="r">Latency</th>
              <th class="r">Polled</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="d in devices" :key="d.id" class="click" @click="navigateTo(`/devices/${d.id}`)">
              <td>
                <div style="font-weight: 500" class="truncate">{{ deviceName(d) }}</div>
                <div class="mono small muted" style="white-space: nowrap">{{ d.ip }}<template v-if="d.vendor"> · {{ d.vendor }}</template></div>
              </td>
              <td><StatusBadge :status="d.status" :managed="d.snmp_enabled" :snmp-reachable="d.snmp_reachable" /></td>
              <td class="text-2">{{ DEVICE_TYPE_LABEL[d.device_type] ?? d.device_type }}</td>
              <td class="text-2">{{ d.location_name ?? '—' }}</td>
              <td><UtilMeter v-if="d.snmp_enabled" :value="d.cpu_pct" /><span v-else class="muted">—</span></td>
              <td><UtilMeter v-if="d.snmp_enabled" :value="d.mem_pct" /><span v-else class="muted">—</span></td>
              <td class="r mono small" style="white-space: nowrap">
                <span style="color: var(--rx)">↓</span> {{ formatBps(d.rx_bps) }}<br />
                <span style="color: var(--tx)">↑</span> {{ formatBps(d.tx_bps) }}
              </td>
              <td class="r mono small" style="white-space: nowrap">{{ formatMs(d.latency_ms) }}</td>
              <td class="r small muted">{{ d.last_polled_at ? timeAgo(d.last_polled_at) : 'via ' + d.discovered_via }}</td>
            </tr>
          </tbody>
        </table>
        <div v-if="!loading && !devices.length" class="empty">
          <strong>No devices found</strong>
          Run a discovery scan or add a device manually.
        </div>
      </div>
    </div>

    <AppModal v-model="showAdd" title="Add device">
      <form id="add-device" class="form-grid" @submit.prevent="addDevice">
        <label class="field">
          <span>IP address</span>
          <input v-model="form.ip" class="input mono" placeholder="10.0.0.1" required />
        </label>
        <label class="field">
          <span>Display name</span>
          <input v-model="form.displayName" class="input" placeholder="Optional" />
        </label>
        <label class="field">
          <span>SNMP credential</span>
          <select v-model="form.credentialId" class="select">
            <option value="">None (inventory only)</option>
            <option v-for="c in credentials" :key="c.id" :value="c.id">{{ c.name }} (v{{ c.version }})</option>
          </select>
        </label>
        <label class="field">
          <span>Location</span>
          <select v-model="form.locationId" class="select">
            <option value="">From sysLocation</option>
            <option v-for="l in locations" :key="l.id" :value="l.id">{{ l.name }}</option>
          </select>
        </label>
        <label class="field full">
          <span>Device type</span>
          <select v-model="form.deviceType" class="select">
            <option value="">Auto-detect</option>
            <option v-for="(label, k) in DEVICE_TYPE_LABEL" :key="k" :value="k">{{ label }}</option>
          </select>
        </label>
        <div v-if="formError" class="error-box full">{{ formError }}</div>
      </form>
      <template #footer>
        <button class="btn" @click="showAdd = false">Cancel</button>
        <button class="btn primary" form="add-device" :disabled="saving">{{ saving ? 'Adding & polling…' : 'Add device' }}</button>
      </template>
    </AppModal>
  </div>
</template>

<style scoped>
.filters {
  display: flex;
  gap: 10px;
  padding: 14px 16px;
  border-bottom: 1px solid var(--border);
  flex-wrap: wrap;
}
.filters .select {
  width: auto;
  min-width: 140px;
}
.search {
  position: relative;
  flex: 1;
  min-width: 220px;
}
.search svg {
  position: absolute;
  left: 10px;
  top: 9px;
  color: var(--muted);
}
.search .input {
  padding-left: 32px;
}
</style>
