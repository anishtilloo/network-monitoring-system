<script setup lang="ts">
definePageMeta({ permission: 'dashboard:read' });
useHead({ title: 'Overview · EMS' });

const api = useApi();
const auth = useAuth();
const range = ref('1h');
const summary = ref<any>(null);
const series = ref<any[]>([]);
const sites = ref<any[]>([]);
const updated = ref<Date | null>(null);
const p = palette();

async function load() {
  const [s, ts, l] = await Promise.all([
    api('/api/dashboard/summary'),
    api(`/api/dashboard/timeseries?range=${range.value}`),
    auth.can('locations:read') ? api('/api/locations') : Promise.resolve([]),
  ]);
  summary.value = s;
  series.value = ts.points;
  sites.value = l;
  updated.value = new Date();
}
watch(range, load);
let timer: ReturnType<typeof setInterval>;
onMounted(() => {
  load();
  timer = setInterval(load, 30_000);
});
onBeforeUnmount(() => clearInterval(timer));

const TYPE_COLORS: Record<string, string> = {
  router: '#38bdf8',
  switch: '#2dd4bf',
  firewall: '#f472b6',
  server: '#a78bfa',
  'access-point': '#fbbf24',
  printer: '#94a3b8',
  storage: '#60a5fa',
  unknown: '#475569',
};

const statusOption = computed(() => {
  const s = summary.value;
  if (!s) return {};
  const managedUnknown = Math.max(0, s.total - s.up - s.down - s.unmanaged);
  const data = [
    { name: 'Up', value: s.up, itemStyle: { color: p.ok } },
    { name: 'Down', value: s.down, itemStyle: { color: p.crit } },
    { name: 'Unknown', value: managedUnknown, itemStyle: { color: p.idle } },
    { name: 'Unmanaged', value: s.unmanaged, itemStyle: { color: '#334155' } },
  ].filter((d) => d.value > 0);
  return {
    tooltip: { trigger: 'item', backgroundColor: p.surface, borderColor: p.grid, textStyle: { color: '#e6ecf2' } },
    series: [
      {
        type: 'pie',
        radius: ['62%', '84%'],
        center: ['50%', '50%'],
        padAngle: 2,
        itemStyle: { borderRadius: 4 },
        label: { show: false },
        data,
      },
    ],
    graphic: [],
  };
});

const typeOption = computed(() => {
  const rows = summary.value?.by_type ?? [];
  return {
    grid: { left: 4, right: 30, top: 4, bottom: 4, containLabel: true },
    tooltip: { trigger: 'item', backgroundColor: p.surface, borderColor: p.grid, textStyle: { color: '#e6ecf2' } },
    xAxis: { type: 'value', show: false },
    yAxis: {
      type: 'category',
      inverse: true,
      data: rows.map((r: any) => DEVICE_TYPE_LABEL[r.type] ?? r.type),
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: { color: p.text, fontSize: 12 },
    },
    series: [
      {
        type: 'bar',
        barWidth: 12,
        data: rows.map((r: any) => ({ value: r.count, itemStyle: { color: TYPE_COLORS[r.type] ?? p.idle, borderRadius: 3 } })),
        label: { show: true, position: 'right', color: p.text, fontSize: 12 },
      },
    ],
  };
});

const health = computed(() => {
  const s = summary.value;
  if (!s || !s.total) return null;
  const managed = s.total - s.unmanaged;
  return managed ? Math.round((s.up / managed) * 100) : null;
});
</script>

<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h1>Network overview</h1>
        <p>
          Live health across all monitored devices
          <span v-if="updated"> · updated {{ updated.toLocaleTimeString() }}</span>
        </p>
      </div>
      <div class="row">
        <RangePicker v-model="range" />
        <button class="btn" title="Refresh" @click="load"><AppIcon name="refresh" /></button>
      </div>
    </div>

    <template v-if="summary">
      <div class="grid g-kpi" style="margin-bottom: 16px">
        <StatCard label="Devices" :value="summary.total">
          <span><span class="dot up" style="display: inline-block; margin-right: 5px" />{{ summary.up }} up</span>
          <span v-if="summary.down" style="color: var(--crit)">{{ summary.down }} down</span>
          <span v-if="summary.unmanaged" class="muted">{{ summary.unmanaged }} unmanaged</span>
        </StatCard>
        <StatCard
          label="Availability"
          :value="health == null ? '—' : health + '%'"
          :tone="health == null ? undefined : health >= 99 ? 'ok' : health >= 90 ? 'warn' : 'crit'"
          :sub="`${summary.sites} site${summary.sites === 1 ? '' : 's'}`"
        />
        <StatCard label="Avg CPU" :value="formatPct(summary.avg_cpu, 1)" :pct="summary.avg_cpu" />
        <StatCard label="Avg memory" :value="formatPct(summary.avg_mem, 1)" :pct="summary.avg_mem" />
        <StatCard label="Inbound" :value="formatBps(summary.rx_bps)" :sub="`Outbound ${formatBps(summary.tx_bps)}`" />
        <StatCard label="Avg latency" :value="summary.avg_latency == null ? '—' : summary.avg_latency + ' ms'" sub="SNMP response time" />
      </div>

      <div class="grid g-main" style="margin-bottom: 16px">
        <div class="card">
          <div class="card-head"><h3>Network throughput</h3><span class="small muted">sum of all interfaces</span></div>
          <div class="card-body">
            <TimeChart
              :points="series"
              kind="bps"
              :height="290"
              :series="[
                { key: 'rx', name: 'Inbound', color: p.rx },
                { key: 'tx', name: 'Outbound', color: p.tx },
              ]"
            />
          </div>
        </div>
        <div class="card">
          <div class="card-head"><h3>Device status</h3></div>
          <div class="card-body donut">
            <ClientOnly>
              <VChart :option="statusOption" autoresize style="height: 170px" />
            </ClientOnly>
            <div class="donut-center">
              <div class="num" style="font-size: 26px; font-weight: 600">{{ summary.total }}</div>
              <div class="small muted">devices</div>
            </div>
            <ClientOnly>
              <VChart :option="typeOption" autoresize :style="{ height: Math.max(80, summary.by_type.length * 26) + 'px' }" />
            </ClientOnly>
          </div>
        </div>
      </div>

      <div class="grid g-2" style="margin-bottom: 16px">
        <div class="card">
          <div class="card-head"><h3>Fleet CPU &amp; memory</h3><span class="small muted">average of devices</span></div>
          <div class="card-body">
            <TimeChart
              :points="series"
              kind="pct"
              :series="[
                { key: 'cpu', name: 'CPU', color: p.cpu, area: false },
                { key: 'mem', name: 'Memory', color: p.mem, area: false },
              ]"
            />
          </div>
        </div>
        <div class="card">
          <div class="card-head"><h3>Top talkers</h3><span class="small muted">current in + out</span></div>
          <div class="card-body"><TopList :items="summary.top_bandwidth" kind="bps" /></div>
        </div>
      </div>

      <div class="grid g-3" style="margin-bottom: 16px">
        <div class="card">
          <div class="card-head"><h3>Highest CPU</h3></div>
          <div class="card-body"><TopList :items="summary.top_cpu" kind="pct" /></div>
        </div>
        <div class="card">
          <div class="card-head"><h3>Highest memory</h3></div>
          <div class="card-body"><TopList :items="summary.top_mem" kind="pct" /></div>
        </div>
        <div class="card">
          <div class="card-head">
            <h3>Active issues</h3>
            <span class="badge" :class="summary.issues.length ? 'crit' : 'ok'">{{ summary.issues.length }}</span>
          </div>
          <div class="card-body">
            <div v-if="summary.issues.length" class="issues">
              <NuxtLink v-for="i in summary.issues" :key="i.id" :to="`/devices/${i.id}`" class="issue">
                <AppIcon name="alert" :size="15" :style="{ color: i.severity === 'critical' ? 'var(--crit)' : 'var(--warn)' }" />
                <div class="grow" style="min-width: 0">
                  <div class="truncate">{{ i.name }}</div>
                  <div class="small muted">{{ i.message }} · {{ timeAgo(i.last_polled_at) }}</div>
                </div>
              </NuxtLink>
            </div>
            <div v-else class="empty"><strong>All clear</strong>No devices down or over threshold.</div>
          </div>
        </div>
      </div>

      <div v-if="auth.can('locations:read')" class="card">
        <div class="card-head">
          <h3>Sites</h3>
          <NuxtLink to="/map" class="btn sm ghost">Open map →</NuxtLink>
        </div>
        <div class="card-body">
          <ClientOnly><SiteMap :sites="sites" height="360px" /></ClientOnly>
        </div>
      </div>
    </template>
    <div v-else class="empty"><div class="spinner" style="margin: 0 auto" /></div>
  </div>
</template>

<style scoped>
.donut {
  position: relative;
}
.donut-center {
  position: absolute;
  top: 14px;
  left: 0;
  right: 0;
  height: 170px;
  display: grid;
  place-content: center;
  text-align: center;
  pointer-events: none;
}
.issues {
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: 260px;
  overflow-y: auto;
}
.issue {
  display: flex;
  gap: 10px;
  align-items: flex-start;
  padding: 8px;
  border-radius: var(--radius-sm);
  font-size: 13px;
}
.issue:hover {
  background: var(--surface-2);
}
</style>
