<script setup lang="ts">
import type { Site } from '~/components/SiteMap.vue';

definePageMeta({ permission: 'locations:read' });
useHead({ title: 'Locations · EMS' });

const api = useApi();
const auth = useAuth();
const sites = ref<Site[]>([]);
const selected = ref<number | null>(null);

async function load() {
  sites.value = await api('/api/locations');
}
let timer: ReturnType<typeof setInterval>;
onMounted(() => {
  load();
  timer = setInterval(load, 30_000);
});
onBeforeUnmount(() => clearInterval(timer));

const unplaced = computed(() => sites.value.filter((s) => s.latitude == null).length);

// ---------- create / edit ----------
const show = ref(false);
const picking = ref(false);
const editingId = ref<number | null>(null);
const form = reactive({ name: '', address: '', latitude: '' as any, longitude: '' as any });
const error = ref('');

function openNew() {
  editingId.value = null;
  Object.assign(form, { name: '', address: '', latitude: '', longitude: '' });
  error.value = '';
  show.value = true;
}
function openEdit(s: Site) {
  editingId.value = s.id;
  Object.assign(form, { name: s.name, address: s.address, latitude: s.latitude ?? '', longitude: s.longitude ?? '' });
  error.value = '';
  show.value = true;
}
function startPick() {
  show.value = false;
  picking.value = true;
}
function onPick(lat: number, lng: number) {
  form.latitude = lat;
  form.longitude = lng;
  picking.value = false;
  show.value = true;
}
async function save() {
  error.value = '';
  const body = {
    name: form.name,
    address: form.address,
    latitude: form.latitude === '' ? null : Number(form.latitude),
    longitude: form.longitude === '' ? null : Number(form.longitude),
  };
  try {
    if (editingId.value) await api(`/api/locations/${editingId.value}`, { method: 'PATCH', body });
    else await api('/api/locations', { method: 'POST', body });
    show.value = false;
    await load();
  } catch (e) {
    error.value = apiError(e);
  }
}
async function remove(s: Site) {
  if (!confirm(`Delete site "${s.name}"? Its ${s.device_count} devices will become unassigned.`)) return;
  await api(`/api/locations/${s.id}`, { method: 'DELETE' });
  await load();
}
const statusColor = (s: Site) =>
  s.device_count === 0 || (!s.up_count && !s.down_count) ? 'var(--idle)' : s.down_count && !s.up_count ? 'var(--crit)' : s.down_count ? 'var(--warn)' : 'var(--ok)';
</script>

<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h1>Locations</h1>
        <p>
          {{ sites.length }} sites<template v-if="unplaced"> · {{ unplaced }} not yet placed on the map</template>. Devices are linked
          automatically from their SNMP <span class="mono">sysLocation</span>.
        </p>
      </div>
      <button v-if="auth.can('locations:write')" class="btn primary" @click="openNew"><AppIcon name="plus" /> Add site</button>
    </div>

    <div class="layout">
      <div class="card map-card">
        <div v-if="picking" class="pick-banner">
          <AppIcon name="pin" /> Click on the map to set the site position
          <button class="btn sm" @click="(picking = false), (show = true)">Cancel</button>
        </div>
        <ClientOnly>
          <SiteMap :sites="sites" :picking="picking" :selected-id="selected" height="calc(100vh - 180px)" @pick="onPick" @select="selected = $event" />
        </ClientOnly>
      </div>

      <div class="card list">
        <div v-for="s in sites" :key="s.id" class="site" :class="{ on: selected === s.id }" @click="selected = s.id">
          <span class="dot" :style="{ background: statusColor(s) }" />
          <div class="grow" style="min-width: 0">
            <div class="row" style="justify-content: space-between">
              <strong class="truncate">{{ s.name }}</strong>
              <span class="small muted num">{{ s.device_count }} dev</span>
            </div>
            <div class="small muted truncate">{{ s.address || (s.latitude == null ? 'No coordinates' : `${s.latitude}, ${s.longitude}`) }}</div>
            <div class="row small" style="margin-top: 6px; gap: 12px">
              <span class="text-2">CPU {{ formatPct(s.avg_cpu) }}</span>
              <span class="text-2">Mem {{ formatPct(s.avg_mem) }}</span>
              <span class="text-2">↓ {{ formatBps(s.rx_bps) }}</span>
            </div>
            <div v-if="auth.can('locations:write')" class="row" style="margin-top: 8px; gap: 6px">
              <button class="btn sm" @click.stop="openEdit(s)"><AppIcon name="edit" /> {{ s.latitude == null ? 'Place' : 'Edit' }}</button>
              <NuxtLink :to="`/devices?locationId=${s.id}`" class="btn sm ghost" @click.stop>Devices</NuxtLink>
              <button class="btn sm ghost" style="margin-left: auto" @click.stop="remove(s)"><AppIcon name="trash" /></button>
            </div>
          </div>
        </div>
        <div v-if="!sites.length" class="empty"><strong>No sites yet</strong>Add one, or run discovery to import sysLocation values.</div>
      </div>
    </div>

    <AppModal v-model="show" :title="editingId ? 'Edit site' : 'New site'">
      <form id="site-form" class="form-grid" @submit.prevent="save">
        <label class="field full">
          <span>Name</span>
          <input v-model="form.name" class="input" required placeholder="e.g. Mumbai DC" />
          <span class="hint">Devices whose sysLocation contains this name are linked automatically.</span>
        </label>
        <label class="field full">
          <span>Address</span>
          <input v-model="form.address" class="input" placeholder="Optional" />
        </label>
        <label class="field">
          <span>Latitude</span>
          <input v-model="form.latitude" class="input mono" type="number" step="any" min="-90" max="90" />
        </label>
        <label class="field">
          <span>Longitude</span>
          <input v-model="form.longitude" class="input mono" type="number" step="any" min="-180" max="180" />
        </label>
        <div class="full">
          <button type="button" class="btn sm" @click="startPick"><AppIcon name="pin" /> Pick on map</button>
        </div>
        <div v-if="error" class="error-box full">{{ error }}</div>
      </form>
      <template #footer>
        <button class="btn" @click="show = false">Cancel</button>
        <button class="btn primary" form="site-form">Save</button>
      </template>
    </AppModal>
  </div>
</template>

<style scoped>
.layout {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 320px;
  gap: 16px;
}
.map-card {
  position: relative;
  padding: 0;
  overflow: hidden;
}
.pick-banner {
  position: absolute;
  z-index: 500;
  top: 12px;
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px 8px 14px;
  border-radius: 999px;
  background: var(--surface-2);
  border: 1px solid var(--accent);
  color: var(--accent);
  font-weight: 500;
  white-space: nowrap;
}
.list {
  max-height: calc(100vh - 180px);
  overflow-y: auto;
  padding: 6px;
}
.site {
  display: flex;
  gap: 10px;
  align-items: flex-start;
  padding: 12px 10px;
  border-radius: var(--radius-sm);
  cursor: pointer;
}
.site .dot {
  margin-top: 6px;
}
.site:hover,
.site.on {
  background: var(--surface-2);
}
@media (max-width: 1000px) {
  .layout {
    grid-template-columns: 1fr;
  }
  .list {
    max-height: none;
  }
}
</style>
