<script setup lang="ts">
const props = defineProps<{ credentials: any[] }>();
const emit = defineEmits<{ changed: []; running: [value: boolean] }>();

const api = useApi();
const auth = useAuth();
const canEdit = computed(() => auth.can('discovery:configure'));
const canRun = computed(() => auth.can('discovery:run'));

const status = ref<any>(null);
const ignored = ref<any[]>([]);
const saving = ref(false);
const errors = ref<string[]>([]);
const notice = ref('');
const runBusy = ref('');

const form = reactive({
  passiveEnabled: false,
  passiveIntervalMin: 15,
  activeEnabled: false,
  activeIntervalMin: 120,
  allowedSubnets: '',
  scanRanges: '',
  seedIps: '',
  excludedRanges: '',
  dnsServers: '',
  credentialIds: [] as number[],
  maxHops: 3,
  resolveDns: true,
});

const toLines = (v: string) => v.split(/[\n,]+/).map((t) => t.trim()).filter(Boolean);
const fromLines = (v: string[] | null | undefined) => (v ?? []).join('\n');

function apply(s: any) {
  status.value = s;
  Object.assign(form, {
    passiveEnabled: s.passiveEnabled,
    passiveIntervalMin: s.passiveIntervalMin,
    activeEnabled: s.activeEnabled,
    activeIntervalMin: s.activeIntervalMin,
    allowedSubnets: fromLines(s.allowedSubnets),
    scanRanges: fromLines(s.scanRanges),
    seedIps: fromLines(s.seedIps),
    excludedRanges: fromLines(s.excludedRanges),
    dnsServers: fromLines(s.dnsServers),
    credentialIds: [...s.credentialIds],
    maxHops: s.maxHops,
    resolveDns: s.resolveDns,
  });
}

// Periodic refresh updates only status (last/next run, running flags) so unsaved edits survive.
async function loadSettings(full = true) {
  const s = await api('/api/discovery/settings');
  if (full) apply(s);
  else status.value = s;
}
async function loadIgnored() {
  ignored.value = await api('/api/discovery/ignored');
}

function errorsFrom(e: any): string[] {
  const data = e?.data ?? e?.response?._data;
  if (Array.isArray(data?.details) && data.details.length) return data.details.map(String);
  if (data?.details && typeof data.details === 'object')
    return Object.entries(data.details).flatMap(([k, v]) => (Array.isArray(v) ? v.map((m) => `${k}: ${m}`) : []));
  return [apiError(e)];
}

async function save() {
  errors.value = [];
  notice.value = '';
  saving.value = true;
  try {
    const body = {
      passiveEnabled: form.passiveEnabled,
      passiveIntervalMin: Number(form.passiveIntervalMin),
      activeEnabled: form.activeEnabled,
      activeIntervalMin: Number(form.activeIntervalMin),
      allowedSubnets: toLines(form.allowedSubnets),
      scanRanges: toLines(form.scanRanges),
      seedIps: toLines(form.seedIps),
      excludedRanges: toLines(form.excludedRanges),
      dnsServers: toLines(form.dnsServers),
      // credential order is the order the user ticked them (v-model appends on check, removes on uncheck)
      credentialIds: form.credentialIds.filter((id) => props.credentials.some((c) => c.id === id)),
      maxHops: Number(form.maxHops),
      resolveDns: form.resolveDns,
    };
    apply(await api('/api/discovery/settings', { method: 'PUT', body }));
    notice.value = 'Settings saved.';
  } catch (e) {
    errors.value = errorsFrom(e);
  } finally {
    saving.value = false;
  }
}

async function runNow(kind: 'passive' | 'active') {
  errors.value = [];
  notice.value = '';
  runBusy.value = kind;
  try {
    await api('/api/discovery/settings/run', { method: 'POST', body: { kind } });
    notice.value = `${kind === 'passive' ? 'Passive' : 'Active'} run started.`;
    await loadSettings(false);
    emit('changed');
  } catch (e) {
    errors.value = errorsFrom(e);
  } finally {
    runBusy.value = '';
  }
}

async function unignore(ip: string) {
  errors.value = [];
  try {
    await api(`/api/discovery/ignored/${encodeURIComponent(ip)}`, { method: 'DELETE' });
    await loadIgnored();
  } catch (e) {
    errors.value = errorsFrom(e);
  }
}

const ordinal = (n: number) => n + (['th', 'st', 'nd', 'rd'][(n % 100 >= 11 && n % 100 <= 13) || n % 10 > 3 ? 0 : n % 10] ?? 'th');
const nextRun = (enabled: boolean, ts: string | null) => (enabled && ts ? formatDateTime(ts) : '—');
const loops = computed(() => [
  { kind: 'passive' as const, label: 'Passive', running: status.value?.passiveRunning, last: status.value?.lastPassiveAt, next: status.value?.nextPassiveAt, enabled: status.value?.passiveEnabled },
  { kind: 'active' as const, label: 'Active', running: status.value?.activeRunning, last: status.value?.lastActiveAt, next: status.value?.nextActiveAt, enabled: status.value?.activeEnabled },
]);

// A background run starting or ending changes the scan history: tell the page so it refreshes.
watch(
  () => [!!status.value?.passiveRunning, !!status.value?.activeRunning] as const,
  (now, before) => {
    emit('running', now[0] || now[1]);
    if (before && (now[0] !== before[0] || now[1] !== before[1])) emit('changed');
  },
);

let timer: ReturnType<typeof setInterval>;
onMounted(async () => {
  await Promise.all([loadSettings(), loadIgnored()]);
  timer = setInterval(() => {
    loadSettings(false).catch(() => {});
    loadIgnored().catch(() => {});
  }, 10000);
});
onBeforeUnmount(() => clearInterval(timer));
</script>

<template>
  <div class="card">
    <div class="card-head"><h3>Automatic discovery</h3></div>
    <form v-if="status" class="card-body stack" style="gap: 14px" @submit.prevent="save">
      <div v-for="l in loops" :key="l.kind" class="loop">
        <label class="check">
          <input v-if="l.kind === 'passive'" v-model="form.passiveEnabled" type="checkbox" :disabled="!canEdit" />
          <input v-else v-model="form.activeEnabled" type="checkbox" :disabled="!canEdit" />
          <strong>{{ l.label }} discovery</strong>
          <span v-if="l.running" class="badge accent">running</span>
        </label>
        <div class="row" style="gap: 8px; flex-wrap: wrap">
          <span class="small muted">every</span>
          <input v-if="l.kind === 'passive'" v-model.number="form.passiveIntervalMin" class="input" type="number" min="5" style="width: 80px" :disabled="!canEdit" />
          <input v-else v-model.number="form.activeIntervalMin" class="input" type="number" min="30" style="width: 80px" :disabled="!canEdit" />
          <span class="small muted">min</span>
          <button v-if="canRun" type="button" class="btn sm" :disabled="!!l.running || !!runBusy" @click="runNow(l.kind)">Run now</button>
        </div>
        <div class="small muted">Last run {{ timeAgo(l.last) }} · Next run {{ nextRun(l.enabled, l.next) }}</div>
      </div>

      <label class="field">
        <span>Allowed subnets</span>
        <textarea v-model="form.allowedSubnets" class="input mono" rows="3" placeholder="192.168.0.0/16" :disabled="!canEdit" />
        <span class="hint">Discovery only ever adds hosts inside these networks. One per line.</span>
      </label>
      <label class="field">
        <span>Scan ranges</span>
        <textarea v-model="form.scanRanges" class="input mono" rows="3" placeholder="192.168.1.0/24" :disabled="!canEdit" />
        <span class="hint">Swept by the active loop. One per line.</span>
      </label>
      <label class="field">
        <span>Seed IPs</span>
        <textarea v-model="form.seedIps" class="input mono" rows="2" placeholder="192.168.1.1" :disabled="!canEdit" />
        <span class="hint">Routers or switches whose tables are followed. One per line.</span>
      </label>
      <label class="field">
        <span>Excluded ranges</span>
        <textarea v-model="form.excludedRanges" class="input mono" rows="2" :disabled="!canEdit" />
      </label>

      <div class="field">
        <span>Credential profiles (tried in order)</span>
        <label v-for="c in credentials" :key="c.id" class="check">
          <input v-model="form.credentialIds" type="checkbox" :value="c.id" :disabled="!canEdit || c.unreadable" />
          <span v-if="form.credentialIds.includes(c.id)" class="badge accent num" :title="'Tried ' + ordinal(form.credentialIds.indexOf(c.id) + 1)">{{ form.credentialIds.indexOf(c.id) + 1 }}</span>
          {{ c.name }} <span class="badge">v{{ c.version }}</span>
          <span v-if="c.unreadable" class="badge crit">re-enter secret</span>
        </label>
        <span v-if="!credentials.length" class="hint">Add a credential profile below first.</span>
        <span v-else class="hint">Profiles are tried in the order you tick them.</span>
      </div>

      <div class="row" style="gap: 16px; flex-wrap: wrap">
        <label class="field">
          <span>Max hops (0–5)</span>
          <input v-model.number="form.maxHops" class="input" type="number" min="0" max="5" style="width: 90px" :disabled="!canEdit" />
        </label>
        <label class="check">
          <input v-model="form.resolveDns" type="checkbox" :disabled="!canEdit" />
          <span>Resolve DNS names</span>
        </label>
      </div>
      <label class="field">
        <span>DNS servers</span>
        <textarea v-model="form.dnsServers" class="input mono" rows="2" :disabled="!canEdit" />
        <span class="hint">Leave empty to use the server's resolver. Inside Docker this may not know your internal names.</span>
      </label>

      <div v-if="status.warnings?.length" class="warn-box">
        <div v-for="(m, i) in status.warnings" :key="i">{{ m }}</div>
      </div>
      <div v-if="errors.length" class="error-box">
        <div v-for="(m, i) in errors" :key="i">{{ m }}</div>
      </div>
      <div v-if="notice" class="small muted">{{ notice }}</div>
      <button v-if="canEdit" class="btn primary" style="justify-content: center" :disabled="saving">{{ saving ? 'Saving…' : 'Save' }}</button>
      <div v-else class="small muted">You can view these settings but not change them.</div>
    </form>
    <div v-else class="card-body"><div class="spinner" /></div>

    <div class="card-body" style="padding-top: 0">
      <h4 style="margin: 4px 0 8px">Ignored IPs</h4>
      <div v-for="r in ignored" :key="r.ip" class="ign">
        <div class="grow" style="min-width: 0">
          <div class="mono">{{ r.ip }}</div>
          <div class="small muted truncate">{{ r.device_label || r.reason }} · {{ formatDateTime(r.created_at) }}</div>
        </div>
        <button v-if="canEdit" class="btn ghost sm" @click="unignore(r.ip)">Stop ignoring</button>
      </div>
      <div v-if="!ignored.length" class="small muted">No ignored IPs. Deleting a device adds its IP here.</div>
    </div>
  </div>
</template>

<style scoped>
.warn-box {
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  background: rgba(245, 165, 36, 0.1);
  border: 1px solid rgba(245, 165, 36, 0.35);
  color: #ffc76b;
  font-size: 13px;
}
.loop {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--border);
}
.ign {
  display: flex;
  gap: 10px;
  align-items: center;
  padding: 8px 0;
  border-bottom: 1px solid var(--border);
}
.ign:last-child {
  border-bottom: 0;
}
</style>
