<script setup lang="ts">
definePageMeta({ permission: 'devices:read' });

const api = useApi();
const auth = useAuth();
const route = useRoute();
const id = route.params.id as string;
const p = palette();

const device = ref<any>(null);
const metrics = ref<any[]>([]);
const range = ref('1h');
const polling = ref(false);
const pollMsg = ref('');
const selectedIf = ref<any>(null);
const ifPoints = ref<any[]>([]);

useHead(() => ({ title: device.value ? `${deviceName(device.value)} · EMS` : 'Device · EMS' }));

async function loadDevice() {
  device.value = await api(`/api/devices/${id}`);
}
async function loadMetrics() {
  if (!auth.can('metrics:read')) return;
  metrics.value = (await api(`/api/devices/${id}/metrics?range=${range.value}`)).points;
  if (selectedIf.value) await loadIf();
}
async function loadIf() {
  ifPoints.value = (await api(`/api/devices/${id}/interfaces/${selectedIf.value.id}/metrics?range=${range.value}`)).points;
}
async function selectIf(i: any) {
  selectedIf.value = selectedIf.value?.id === i.id ? null : i;
  if (selectedIf.value) await loadIf();
}
watch(range, loadMetrics);

let timer: ReturnType<typeof setInterval>;
onMounted(() => {
  loadDevice().catch(() => showError({ statusCode: 404, statusMessage: 'Device not found' }));
  loadMetrics();
  timer = setInterval(() => {
    loadDevice();
    loadMetrics();
  }, 30_000);
});
onBeforeUnmount(() => clearInterval(timer));

async function pollNow() {
  polling.value = true;
  pollMsg.value = '';
  try {
    const r = await api(`/api/devices/${id}/poll`, { method: 'POST' });
    pollMsg.value = !r.up
      ? `Down — ${r.error}`
      : r.mode === 'snmp'
        ? `SNMP poll OK in ${r.latencyMs} ms · ${r.interfaces} interfaces`
        : r.snmp === false
          ? 'Online, but SNMP did not answer (see note below)'
          : `Online · ${r.latencyMs ?? '?'} ms`;
    await Promise.all([loadDevice(), loadMetrics()]);
  } finally {
    polling.value = false;
  }
}

const latest = computed(() => [...metrics.value].reverse().find((m) => m.mem_total));
const ifaces = computed(() => device.value?.interfaces ?? []);
const ifUtil = (i: any) => (i.speed_bps ? (Math.max(i.in_bps ?? 0, i.out_bps ?? 0) / i.speed_bps) * 100 : null);

// ---------- edit ----------
const showEdit = ref(false);
const locations = ref<any[]>([]);
const credentials = ref<any[]>([]);
const edit = reactive({ displayName: '', credentialId: '' as any, locationId: '' as any, deviceType: 'unknown', snmpEnabled: true });
const editError = ref('');
async function openEdit() {
  const d = device.value;
  Object.assign(edit, {
    displayName: d.display_name ?? '',
    credentialId: d.credential_id ?? '',
    locationId: d.location_id ?? '',
    deviceType: d.device_type,
    snmpEnabled: d.snmp_enabled,
  });
  editError.value = '';
  showEdit.value = true;
  const [l, c] = await Promise.all([
    auth.can('locations:read') ? api('/api/locations') : [],
    auth.can('discovery:read') ? api('/api/discovery/credentials') : [],
  ]);
  locations.value = l;
  credentials.value = c;
}
async function saveEdit() {
  try {
    await api(`/api/devices/${id}`, {
      method: 'PATCH',
      body: {
        displayName: edit.displayName || null,
        credentialId: edit.credentialId ? Number(edit.credentialId) : null,
        locationId: edit.locationId ? Number(edit.locationId) : null,
        deviceType: edit.deviceType,
        snmpEnabled: edit.snmpEnabled,
      },
    });
    showEdit.value = false;
    await loadDevice();
  } catch (e) {
    editError.value = apiError(e);
  }
}
async function remove() {
  if (!confirm(`Delete ${deviceName(device.value)} and all of its metrics? Automatic discovery will ignore ${device.value.ip} until you stop ignoring it on the Discovery page.`)) return;
  await api(`/api/devices/${id}`, { method: 'DELETE' });
  await navigateTo('/devices');
}
</script>

<template>
  <div class="page">
    <NuxtLink to="/devices" class="btn ghost sm" style="margin-bottom: 12px; margin-left: -8px"><AppIcon name="back" /> Devices</NuxtLink>

    <template v-if="device">
      <div class="page-head">
        <div>
          <div class="row" style="gap: 12px">
            <h1>{{ deviceName(device) }}</h1>
            <StatusBadge :status="device.status" :managed="device.snmp_enabled" :snmp-reachable="device.snmp_reachable" />
          </div>
          <p>
            <span class="mono">{{ device.ip }}</span> · {{ DEVICE_TYPE_LABEL[device.device_type] }}
            <template v-if="device.vendor"> · {{ device.vendor }}</template>
            <template v-if="device.location_name"> · {{ device.location_name }}</template>
          </p>
        </div>
        <div class="row">
          <span v-if="pollMsg" class="small muted">{{ pollMsg }}</span>
          <RangePicker v-if="device.snmp_enabled" v-model="range" />
          <button v-if="auth.can('devices:write')" class="btn" :disabled="polling" @click="pollNow">
            <span v-if="polling" class="spinner" /><AppIcon v-else name="refresh" /> Poll now
          </button>
          <button v-if="auth.can('devices:write')" class="btn" @click="openEdit"><AppIcon name="edit" /> Edit</button>
          <button v-if="auth.can('devices:delete')" class="btn danger" @click="remove"><AppIcon name="trash" /></button>
        </div>
      </div>

      <div v-if="!device.snmp_enabled" class="card note">
        <strong>Ping-only monitoring.</strong>
        <span class="text-2">
          Found via {{ { arp: 'an ARP table', ping: 'a ping sweep', manual: 'manual entry', 'snmp-scan': 'SNMP' }[device.discovered_via as string] ?? device.discovered_via }}.
          Up/down and latency come from ping (or a TCP probe). To also collect CPU, memory and bandwidth, the device must run an SNMP
          agent; then assign a credential with <em>Edit</em>.
        </span>
      </div>
      <div v-else-if="device.snmp_reachable === false" class="card note warn">
        <strong>Online, but not answering SNMP.</strong>
        <span class="text-2">
          The device replies to {{ device.reach_method === 'tcp' ? 'TCP' : 'ping' }}, so it is up, but the SNMP request with
          “{{ device.credential_name }}” got no answer. Usually SNMP is disabled on the device (phones, laptops and most home routers don't
          run it), the community / v3 user is wrong, or a firewall blocks UDP 161. Use <em>Discovery → Test</em> to try credentials.
        </span>
      </div>

      <div class="grid g-kpi" style="margin-bottom: 16px">
        <StatCard label="CPU" :value="formatPct(device.cpu_pct, 1)" :pct="device.cpu_pct" />
        <StatCard
          label="Memory"
          :value="formatPct(device.mem_pct, 1)"
          :pct="device.mem_pct"
          :sub="latest ? `${formatBytes(latest.mem_used)} of ${formatBytes(latest.mem_total)}` : undefined"
        />
        <StatCard label="Inbound" :value="formatBps(device.rx_bps)" :sub="`Outbound ${formatBps(device.tx_bps)}`" />
        <StatCard label="Latency" :value="formatMs(device.latency_ms)" :sub="`${({ icmp: 'Ping', tcp: 'TCP probe', snmp: 'SNMP' } as Record<string, string>)[device.reach_method] ?? 'Polled'} · ${timeAgo(device.last_polled_at)}`" />
        <StatCard label="Uptime" :value="formatUptime(device.uptime_seconds)" :sub="`${ifaces.length} interfaces`" />
      </div>

      <template v-if="device.snmp_enabled && device.snmp_reachable !== false && auth.can('metrics:read')">
        <div class="grid g-2" style="margin-bottom: 16px">
          <div class="card">
            <div class="card-head"><h3>CPU &amp; memory</h3></div>
            <div class="card-body">
              <TimeChart
                :points="metrics"
                kind="pct"
                :series="[
                  { key: 'cpu', name: 'CPU', color: p.cpu },
                  { key: 'mem', name: 'Memory', color: p.mem },
                ]"
              />
            </div>
          </div>
          <div class="card">
            <div class="card-head"><h3>Bandwidth</h3></div>
            <div class="card-body">
              <TimeChart
                :points="metrics"
                kind="bps"
                :series="[
                  { key: 'rx', name: 'Inbound', color: p.rx },
                  { key: 'tx', name: 'Outbound', color: p.tx },
                ]"
              />
            </div>
          </div>
        </div>
      </template>

      <div class="grid g-main">
        <div class="card">
          <div class="card-head"><h3>Interfaces</h3><span class="small muted">click a row for its traffic history</span></div>
          <div class="table-wrap" style="margin-top: 8px">
            <table class="table">
              <thead>
                <tr>
                  <th>#</th>
                  <th>Interface</th>
                  <th>Status</th>
                  <th class="r">Speed</th>
                  <th class="r">In</th>
                  <th class="r">Out</th>
                  <th style="width: 140px">Utilisation</th>
                </tr>
              </thead>
              <tbody>
                <template v-for="i in ifaces" :key="i.id">
                  <tr class="click" @click="selectIf(i)">
                    <td class="mono muted">{{ i.if_index }}</td>
                    <td>
                      <div style="font-weight: 500">{{ i.name || i.descr }}</div>
                      <div class="small muted truncate" style="max-width: 280px">
                        {{ i.alias || (i.name !== i.descr ? i.descr : '') }}<template v-if="i.mac_address"> · <span class="mono">{{ i.mac_address }}</span></template>
                      </div>
                    </td>
                    <td>
                      <span class="badge" :class="i.oper_status === 'up' ? 'ok' : i.admin_status === 'down' ? '' : 'crit'">
                        {{ i.admin_status === 'down' ? 'admin down' : i.oper_status }}
                      </span>
                    </td>
                    <td class="r mono small">{{ i.speed_bps ? formatBps(i.speed_bps, 0) : '—' }}</td>
                    <td class="r mono small">{{ formatBps(i.in_bps) }}</td>
                    <td class="r mono small">{{ formatBps(i.out_bps) }}</td>
                    <td><UtilMeter :value="ifUtil(i)" /></td>
                  </tr>
                  <tr v-if="selectedIf?.id === i.id">
                    <td colspan="7" style="background: var(--bg)">
                      <TimeChart
                        :points="ifPoints"
                        kind="bps"
                        :height="200"
                        :series="[
                          { key: 'rx', name: 'In', color: p.rx },
                          { key: 'tx', name: 'Out', color: p.tx },
                        ]"
                      />
                    </td>
                  </tr>
                </template>
              </tbody>
            </table>
            <div v-if="!ifaces.length" class="empty"><strong>No interfaces</strong>Interfaces appear after the first poll.</div>
          </div>
        </div>

        <div class="stack">
          <div class="card">
            <div class="card-head"><h3>System</h3></div>
            <div class="card-body">
              <dl class="kv">
                <dt>sysName</dt>
                <dd>{{ device.sys_name ?? '—' }}</dd>
                <dt>Description</dt>
                <dd class="small text-2">{{ device.sys_descr ?? '—' }}</dd>
                <dt>Object ID</dt>
                <dd class="mono small">{{ device.sys_object_id ?? '—' }}</dd>
                <dt>Contact</dt>
                <dd>{{ device.sys_contact || '—' }}</dd>
                <dt>sysLocation</dt>
                <dd>{{ device.sys_location || '—' }}</dd>
                <dt>MAC</dt>
                <dd class="mono small">{{ device.mac_address ?? '—' }}</dd>
                <dt>Credential</dt>
                <dd>{{ device.credential_name ?? 'None' }}</dd>
                <dt>Discovered</dt>
                <dd>{{ device.discovered_via }} · {{ formatDateTime(device.created_at) }}</dd>
              </dl>
            </div>
          </div>
          <div v-if="auth.can('metrics:read')" class="card">
            <div class="card-head"><h3>Response time</h3></div>
            <div class="card-body">
              <TimeChart :points="metrics" kind="ms" :height="180" :series="[{ key: 'latency', name: 'Latency', color: p.lat }]" />
            </div>
          </div>
        </div>
      </div>

      <AppModal v-model="showEdit" title="Edit device">
        <form id="edit-device" class="form-grid" @submit.prevent="saveEdit">
          <label class="field full">
            <span>Display name</span>
            <input v-model="edit.displayName" class="input" :placeholder="device.hostname ?? device.ip" />
          </label>
          <label class="field">
            <span>SNMP credential</span>
            <select v-model="edit.credentialId" class="select">
              <option value="">None</option>
              <option v-for="c in credentials" :key="c.id" :value="c.id">{{ c.name }} (v{{ c.version }})</option>
            </select>
          </label>
          <label class="field">
            <span>Location</span>
            <select v-model="edit.locationId" class="select">
              <option value="">None</option>
              <option v-for="l in locations" :key="l.id" :value="l.id">{{ l.name }}</option>
            </select>
          </label>
          <label class="field">
            <span>Device type</span>
            <select v-model="edit.deviceType" class="select">
              <option v-for="(label, k) in DEVICE_TYPE_LABEL" :key="k" :value="k">{{ label }}</option>
            </select>
          </label>
          <label class="check" style="align-self: end; height: 34px">
            <input v-model="edit.snmpEnabled" type="checkbox" /> Poll with SNMP
          </label>
          <div v-if="editError" class="error-box full">{{ editError }}</div>
        </form>
        <template #footer>
          <button class="btn" @click="showEdit = false">Cancel</button>
          <button class="btn primary" form="edit-device">Save</button>
        </template>
      </AppModal>
    </template>
    <div v-else class="empty"><div class="spinner" style="margin: 0 auto" /></div>
  </div>
</template>

<style scoped>
.note {
  padding: 14px 16px;
  margin-bottom: 16px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.note.warn {
  border-color: rgba(245, 165, 36, 0.45);
  background: rgba(245, 165, 36, 0.06);
}
</style>
