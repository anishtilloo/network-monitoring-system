<script setup lang="ts">
definePageMeta({ permission: 'discovery:read' });
useHead({ title: 'Discovery · EMS' });

const api = useApi();
const auth = useAuth();

const credentials = ref<any[]>([]);
const jobs = ref<any[]>([]);
const triggerFilter = ref('');
const selectedJob = ref<any>(null);

async function loadCreds() {
  credentials.value = await api('/api/discovery/credentials');
}
async function loadJobs() {
  jobs.value = await api(`/api/discovery/jobs${triggerFilter.value ? '?trigger=' + triggerFilter.value : ''}`);
  if (selectedJob.value) selectedJob.value = await api(`/api/discovery/jobs/${selectedJob.value.id}`);
}
watch(triggerFilter, loadJobs);
// Background runs report through the settings card; a filtered list may hide a running job, so the
// card's flag counts too, and the list also refreshes every 10 s regardless.
const backgroundRunning = ref(false);
const anyRunning = computed(() => backgroundRunning.value || jobs.value.some((j) => j.status === 'running' || j.status === 'queued'));

let timer: ReturnType<typeof setInterval>;
let ticks = 0;
onMounted(async () => {
  await Promise.all([loadCreds(), loadJobs()]);
  if (jobs.value[0]) openJob(jobs.value[0]);
  timer = setInterval(() => {
    ticks++;
    if (anyRunning.value || ticks % 5 === 0) loadJobs().catch(() => {});
  }, 2000);
});
onBeforeUnmount(() => clearInterval(timer));

async function openJob(j: any) {
  selectedJob.value = await api(`/api/discovery/jobs/${j.id}`);
}

// ---------- new scan ----------
const scan = reactive({ targets: '', seeds: '', maxHops: 3, credentialIds: [] as number[], harvestArp: true, pingSweep: true });
const scanError = ref('');
const starting = ref(false);
watch(credentials, (c) => {
  if (!scan.credentialIds.length) scan.credentialIds = c.filter((x) => !x.unreadable).map((x) => x.id);
});
async function startScan() {
  scanError.value = '';
  starting.value = true;
  try {
    const lines = (v: string) => v.split(/[\n,]+/).map((t) => t.trim()).filter(Boolean);
    const targets = lines(scan.targets);
    const seeds = lines(scan.seeds);
    if (!targets.length && !seeds.length) {
      scanError.value = 'Enter at least one target or seed device';
      return;
    }
    const j = await api('/api/discovery/jobs', {
      method: 'POST',
      body: { targets, seeds, maxHops: Number(scan.maxHops), credentialIds: scan.credentialIds, harvestArp: scan.harvestArp, pingSweep: scan.pingSweep },
    });
    await loadJobs();
    await openJob(j);
  } catch (e) {
    scanError.value = apiError(e);
  } finally {
    starting.value = false;
  }
}
const jobError = ref('');
async function cancel(j: any) {
  jobError.value = '';
  try {
    await api(`/api/discovery/jobs/${j.id}/cancel`, { method: 'POST' });
    await loadJobs();
  } catch (e) {
    jobError.value = `Could not cancel the scan: ${apiError(e)}`;
  }
}
const pct = (j: any) => (j.total_hosts ? Math.round((j.scanned_hosts / j.total_hosts) * 100) : 0);
const triggerLabel = (t: string) => ({ manual: 'Manual', passive: 'Passive', active: 'Active' })[t] ?? t;
const triggerBadge = (t: string) => ({ passive: 'accent', active: 'ok' })[t] ?? '';
const jobBadge = (s: string) => ({ completed: 'ok', running: 'accent', queued: 'accent', failed: 'crit', cancelled: 'warn' })[s] ?? '';

// ---------- credential profiles ----------
const showCred = ref(false);
const editingCred = ref<number | null>(null);
const cred = reactive<any>({});
const credError = ref('');
function blankCred() {
  return {
    name: '',
    version: '2c',
    port: 161,
    community: '',
    username: '',
    level: 'authPriv',
    authProtocol: 'sha',
    authKey: '',
    privProtocol: 'aes',
    privKey: '',
  };
}
function openCred(c?: any) {
  editingCred.value = c?.id ?? null;
  Object.assign(cred, blankCred(), c ? { name: c.name, version: c.version, port: c.port } : {});
  credError.value = '';
  showCred.value = true;
}
async function saveCred() {
  credError.value = '';
  const body: any = { name: cred.name, version: cred.version, port: Number(cred.port) };
  if (cred.version === '3') {
    Object.assign(body, { username: cred.username, level: cred.level });
    if (cred.level !== 'noAuthNoPriv') Object.assign(body, { authProtocol: cred.authProtocol, authKey: cred.authKey });
    if (cred.level === 'authPriv') Object.assign(body, { privProtocol: cred.privProtocol, privKey: cred.privKey });
  } else body.community = cred.community;
  try {
    if (editingCred.value) await api(`/api/discovery/credentials/${editingCred.value}`, { method: 'PUT', body });
    else await api('/api/discovery/credentials', { method: 'POST', body });
    showCred.value = false;
    await loadCreds();
  } catch (e) {
    credError.value = apiError(e);
  }
}
async function deleteCred(c: any) {
  if (!confirm(`Delete credential profile "${c.name}"? ${c.device_count} devices use it and will stop being polled.`)) return;
  await api(`/api/discovery/credentials/${c.id}`, { method: 'DELETE' });
  await loadCreds();
}

// ---------- test ----------
const testIp = ref('');
const testFor = ref<any>(null);
const testResult = ref<any>(null);
const testing = ref(false);
async function runTest() {
  testing.value = true;
  testResult.value = null;
  try {
    testResult.value = await api(`/api/discovery/credentials/${testFor.value.id}/test`, { method: 'POST', body: { ip: testIp.value.trim() } });
  } catch (e) {
    testResult.value = { ok: false, error: apiError(e) };
  } finally {
    testing.value = false;
  }
}
</script>

<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h1>Discovery</h1>
        <p>Sweep subnets with SNMP, read neighbour ARP tables, and add everything found to inventory.</p>
      </div>
    </div>

    <div class="grid" style="grid-template-columns: minmax(0, 380px) minmax(0, 1fr); align-items: start" id="disc-grid">
      <div class="stack">
        <AutoDiscoveryCard :credentials="credentials" @changed="loadJobs" @running="(v) => (backgroundRunning = v)" />

        <form v-if="auth.can('discovery:run')" class="card" @submit.prevent="startScan">
          <div class="card-head"><h3>New scan</h3></div>
          <div class="card-body stack" style="gap: 14px">
            <label class="field">
              <span>Targets</span>
              <textarea v-model="scan.targets" class="input" rows="4" placeholder="192.168.1.0/24&#10;10.10.0.1-10.10.0.50&#10;172.16.5.10" />
              <span class="hint">CIDR blocks, ranges or single IPs — one per line. Optional if you give seed devices.</span>
            </label>
            <label class="field">
              <span>Seed devices</span>
              <textarea v-model="scan.seeds" class="input" rows="2" placeholder="10.0.0.1" />
              <span class="hint">Routers or switches whose ARP and routing tables are followed to find more hosts — one IPv4 per line.</span>
            </label>
            <label class="field">
              <span>Max hops</span>
              <input v-model.number="scan.maxHops" class="input" type="number" min="0" max="5" />
            </label>
            <div class="field">
              <span>Credential profiles (tried in order)</span>
              <label v-for="c in credentials" :key="c.id" class="check">
                <input v-model="scan.credentialIds" type="checkbox" :value="c.id" :disabled="c.unreadable" />
                {{ c.name }} <span class="badge">v{{ c.version }}</span>
                <span v-if="c.unreadable" class="badge crit">re-enter secret</span>
              </label>
              <span v-if="!credentials.length" class="hint">Add a credential profile below first.</span>
            </div>
            <label class="check">
              <input v-model="scan.pingSweep" type="checkbox" />
              <span>Ping sweep <span class="muted small">— also add hosts that are online but don't run SNMP</span></span>
            </label>
            <label class="check">
              <input v-model="scan.harvestArp" type="checkbox" />
              <span>Harvest ARP tables <span class="muted small">— finds hosts that don't speak SNMP</span></span>
            </label>
            <div v-if="scanError" class="error-box">{{ scanError }}</div>
            <button class="btn primary" style="justify-content: center" :disabled="starting || !scan.credentialIds.length">
              <AppIcon name="play" /> Start discovery
            </button>
          </div>
        </form>

        <div class="card">
          <div class="card-head">
            <h3>SNMP credentials</h3>
            <button v-if="auth.can('credentials:manage')" class="btn sm" @click="openCred()"><AppIcon name="plus" /> Add</button>
          </div>
          <div class="card-body" style="padding-top: 8px">
            <div v-for="c in credentials" :key="c.id" class="cred">
              <AppIcon name="key" :size="15" style="color: var(--muted); margin-top: 3px" />
              <div class="grow" style="min-width: 0">
                <div class="row" style="gap: 6px">
                  <strong class="truncate">{{ c.name }}</strong><span class="badge">v{{ c.version }}</span>
                  <span v-if="c.unreadable" class="badge crit">re-enter secret</span>
                </div>
                <div class="small truncate" :class="c.unreadable ? '' : 'muted'" :style="c.unreadable ? 'color: #ff9b92' : ''" :title="c.summary">{{ c.summary }} · port {{ c.port }} · {{ c.device_count }} devices</div>
              </div>
              <div class="row" style="gap: 2px">
                <button v-if="auth.can('discovery:run')" class="btn ghost sm" @click="(testFor = c), (testResult = null)">Test</button>
                <button v-if="auth.can('credentials:manage')" class="btn ghost sm" @click="openCred(c)"><AppIcon name="edit" /></button>
                <button v-if="auth.can('credentials:manage')" class="btn ghost sm" @click="deleteCred(c)"><AppIcon name="trash" /></button>
              </div>
            </div>
            <div v-if="!credentials.length" class="empty"><strong>No profiles</strong>Add an SNMP v2c community or v3 user.</div>
          </div>
        </div>
      </div>

      <div class="stack">
        <div class="card">
          <div class="card-head">
            <h3>Scan history</h3>
            <select v-model="triggerFilter" class="select" style="width: auto">
              <option value="">All triggers</option>
              <option value="manual">Manual</option>
              <option value="passive">Passive</option>
              <option value="active">Active</option>
            </select>
          </div>
          <div v-if="jobError" class="error-box" style="margin: 12px 16px 0">{{ jobError }}</div>
          <div class="table-wrap" style="margin-top: 8px">
            <table class="table">
              <thead>
                <tr>
                  <th>Started</th>
                  <th>Trigger</th>
                  <th>Targets</th>
                  <th>Status</th>
                  <th style="width: 180px">Progress</th>
                  <th class="r">Found</th>
                  <th class="r">New</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="j in jobs" :key="j.id" class="click" :style="selectedJob?.id === j.id ? 'background: var(--surface-2)' : ''" @click="openJob(j)">
                  <td class="small">{{ formatDateTime(j.created_at) }}<div class="muted">{{ j.created_by_email }}</div></td>
                  <td><span class="badge" :class="triggerBadge(j.trigger)">{{ triggerLabel(j.trigger) }}</span></td>
                  <td class="mono small truncate" style="max-width: 200px">{{ [...j.targets, ...(j.seeds ?? [])].join(', ') || '—' }}</td>
                  <td><span class="badge" :class="jobBadge(j.status)">{{ j.status }}</span></td>
                  <td>
                    <div class="progress"><div :style="{ width: pct(j) + '%' }" /></div>
                    <div class="small muted num" style="margin-top: 4px">{{ j.scanned_hosts }} / {{ j.total_hosts }} hosts</div>
                  </td>
                  <td class="r num">{{ j.found_devices }}</td>
                  <td class="r num" style="color: var(--accent)">{{ j.new_devices }}</td>
                  <td class="r">
                    <button v-if="j.status === 'running' && auth.can('discovery:run')" class="btn sm danger" @click.stop="cancel(j)">
                      <AppIcon name="stop" />
                    </button>
                  </td>
                </tr>
              </tbody>
            </table>
            <div v-if="!jobs.length" class="empty"><strong>No scans yet</strong>Start one from the panel on the left.</div>
          </div>
        </div>

        <div v-if="selectedJob" class="card">
          <div class="card-head">
            <h3>Results</h3>
            <span class="small muted">{{ selectedJob.results.length }} hosts</span>
          </div>
          <div v-if="selectedJob.note" class="small muted" style="margin: 12px 16px 0">{{ selectedJob.note }}</div>
          <div v-if="selectedJob.error" class="error-box" style="margin: 12px 16px 0">{{ selectedJob.error }}</div>
          <div class="table-wrap" style="margin-top: 8px; max-height: 480px">
            <table class="table">
              <thead>
                <tr>
                  <th>IP</th>
                  <th>Name</th>
                  <th>Type</th>
                  <th>Source</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="r in selectedJob.results" :key="r.id" class="click" @click="r.device_id && navigateTo(`/devices/${r.device_id}`)">
                  <td class="mono">{{ r.ip }}</td>
                  <td>
                    <div>{{ r.sys_name ?? '—' }}</div>
                    <div class="small muted truncate" style="max-width: 360px">{{ r.sys_descr }}</div>
                  </td>
                  <td class="text-2">{{ DEVICE_TYPE_LABEL[r.device_type] ?? '—' }}<div class="small muted">{{ r.vendor }}</div></td>
                  <td><span class="badge" :class="r.source === 'snmp' ? 'ok' : ''">{{ ({ snmp: 'SNMP', ping: 'Ping only', arp: 'ARP only' } as Record<string, string>)[r.source] ?? r.source }}</span></td>
                  <td><span v-if="r.is_new" class="badge accent">new</span></td>
                </tr>
              </tbody>
            </table>
            <div v-if="!selectedJob.results.length" class="empty">
              <template v-if="selectedJob.status === 'running'"><div class="spinner" style="margin: 0 auto 8px" />Scanning…</template>
              <template v-else><strong>Nothing responded</strong>Check the community / v3 user, UDP 161 reachability and device ACLs.</template>
            </div>
          </div>
        </div>
      </div>
    </div>

    <AppModal v-model="showCred" :title="editingCred ? 'Edit credential profile' : 'New credential profile'">
      <form id="cred-form" class="form-grid" @submit.prevent="saveCred">
        <label class="field full">
          <span>Name</span>
          <input v-model="cred.name" class="input" required placeholder="e.g. Core switches v3" />
        </label>
        <label class="field">
          <span>Version</span>
          <select v-model="cred.version" class="select">
            <option value="2c">SNMP v2c</option>
            <option value="3">SNMP v3</option>
            <option value="1">SNMP v1</option>
          </select>
        </label>
        <label class="field">
          <span>Port</span>
          <input v-model="cred.port" class="input mono" type="number" min="1" max="65535" />
        </label>
        <label v-if="cred.version !== '3'" class="field full">
          <span>Community string</span>
          <input v-model="cred.community" class="input mono" type="password" required autocomplete="off" />
          <span v-if="editingCred" class="hint">Secrets are never shown again; re-enter to save changes.</span>
        </label>
        <template v-else>
          <label class="field">
            <span>Username</span>
            <input v-model="cred.username" class="input mono" required />
          </label>
          <label class="field">
            <span>Security level</span>
            <select v-model="cred.level" class="select">
              <option value="authPriv">authPriv</option>
              <option value="authNoPriv">authNoPriv</option>
              <option value="noAuthNoPriv">noAuthNoPriv</option>
            </select>
          </label>
          <template v-if="cred.level !== 'noAuthNoPriv'">
            <label class="field">
              <span>Auth protocol</span>
              <select v-model="cred.authProtocol" class="select">
                <option value="sha">SHA</option>
                <option value="sha256">SHA-256</option>
                <option value="sha512">SHA-512</option>
                <option value="md5">MD5</option>
              </select>
            </label>
            <label class="field">
              <span>Auth key</span>
              <input v-model="cred.authKey" class="input mono" type="password" minlength="8" required autocomplete="off" />
            </label>
          </template>
          <template v-if="cred.level === 'authPriv'">
            <label class="field">
              <span>Privacy protocol</span>
              <select v-model="cred.privProtocol" class="select">
                <option value="aes">AES-128</option>
                <option value="aes256b">AES-256 (Blumenthal)</option>
                <option value="aes256r">AES-256 (Reeder)</option>
                <option value="des">DES</option>
              </select>
            </label>
            <label class="field">
              <span>Privacy key</span>
              <input v-model="cred.privKey" class="input mono" type="password" minlength="8" required autocomplete="off" />
            </label>
          </template>
        </template>
        <div v-if="credError" class="error-box full">{{ credError }}</div>
      </form>
      <template #footer>
        <button class="btn" @click="showCred = false">Cancel</button>
        <button class="btn primary" form="cred-form">Save</button>
      </template>
    </AppModal>

    <AppModal :model-value="!!testFor" :title="`Test “${testFor?.name}”`" @update:model-value="testFor = null">
      <form class="row" @submit.prevent="runTest">
        <input v-model="testIp" class="input mono grow" placeholder="Device IP, e.g. 10.0.0.1" required />
        <button class="btn primary" :disabled="testing">{{ testing ? 'Testing…' : 'Test' }}</button>
      </form>
      <div v-if="testResult" style="margin-top: 14px">
        <div v-if="testResult.ok" class="card" style="padding: 12px; border-color: rgba(34, 197, 94, 0.4)">
          <div class="row" style="margin-bottom: 8px"><span class="badge ok">Reachable</span><span class="small muted">{{ testResult.latencyMs }} ms</span></div>
          <dl class="kv">
            <dt>sysName</dt>
            <dd>{{ testResult.sysName }}</dd>
            <dt>Description</dt>
            <dd class="small">{{ testResult.sysDescr }}</dd>
            <dt>Location</dt>
            <dd>{{ testResult.sysLocation || '—' }}</dd>
            <dt>Uptime</dt>
            <dd>{{ formatUptime(testResult.uptimeSeconds) }}</dd>
          </dl>
        </div>
        <div v-else class="error-box">{{ testResult.error }}</div>
      </div>
    </AppModal>
  </div>
</template>

<style scoped>
.cred {
  display: flex;
  gap: 10px;
  align-items: flex-start;
  padding: 10px 0;
  border-bottom: 1px solid var(--border);
}
.cred:last-child {
  border-bottom: 0;
}
@media (max-width: 1000px) {
  #disc-grid {
    grid-template-columns: 1fr !important;
  }
}
</style>
