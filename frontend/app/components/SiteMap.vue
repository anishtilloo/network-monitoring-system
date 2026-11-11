<script setup lang="ts">
import type { Map as LMap, LayerGroup, LeafletMouseEvent } from 'leaflet';

export interface Site {
  id: number;
  name: string;
  address: string;
  latitude: number | null;
  longitude: number | null;
  device_count: number;
  up_count: number;
  down_count: number;
  avg_cpu: number | null;
  avg_mem: number | null;
  rx_bps: number;
  tx_bps: number;
}

const props = defineProps<{ sites: Site[]; height?: string; picking?: boolean; selectedId?: number | null }>();
const emit = defineEmits<{ pick: [lat: number, lng: number]; select: [id: number] }>();

const el = ref<HTMLElement>();
let map: LMap | null = null;
let layer: LayerGroup | null = null;
let L: typeof import('leaflet') | null = null;

function color(s: Site) {
  if (s.device_count === 0 || (s.up_count === 0 && s.down_count === 0)) return '#64748b';
  if (s.down_count > 0 && s.up_count === 0) return '#f04438';
  if (s.down_count > 0) return '#f5a524';
  return '#22c55e';
}

function render() {
  if (!map || !L || !layer) return;
  layer.clearLayers();
  const placed = props.sites.filter((s) => s.latitude != null && s.longitude != null);
  for (const s of placed) {
    const size = 26 + Math.min(18, s.device_count * 2);
    const icon = L.divIcon({
      className: '',
      html: `<div class="site-pin" style="width:${size}px;height:${size}px;background:${color(s)}">${s.device_count}</div>`,
      iconSize: [size, size],
      iconAnchor: [size / 2, size / 2],
    });
    const m = L.marker([s.latitude!, s.longitude!], { icon }).addTo(layer);
    m.bindPopup(
      `<strong style="font-size:14px">${escapeHtml(s.name)}</strong>
       ${s.address ? `<div style="color:var(--muted);margin-top:2px">${escapeHtml(s.address)}</div>` : ''}
       <div style="display:grid;grid-template-columns:auto auto;gap:4px 14px;margin-top:10px">
         <span style="color:var(--muted)">Devices</span><span>${s.device_count} (<span style="color:var(--ok)">${s.up_count} up</span>${s.down_count ? `, <span style="color:var(--crit)">${s.down_count} down</span>` : ''})</span>
         <span style="color:var(--muted)">Avg CPU</span><span>${formatPct(s.avg_cpu)}</span>
         <span style="color:var(--muted)">Avg memory</span><span>${formatPct(s.avg_mem)}</span>
         <span style="color:var(--muted)">Traffic</span><span>↓ ${formatBps(s.rx_bps)} · ↑ ${formatBps(s.tx_bps)}</span>
       </div>
       <a href="/devices?locationId=${s.id}" style="display:inline-block;margin-top:10px;color:var(--accent)">View devices →</a>`,
    );
    m.on('click', () => emit('select', s.id));
  }
  if (placed.length && !fitted) {
    fitted = true;
    if (placed.length === 1) map.setView([placed[0]!.latitude!, placed[0]!.longitude!], 10);
    else map.fitBounds(L.latLngBounds(placed.map((s) => [s.latitude!, s.longitude!] as [number, number])).pad(0.3));
  }
}
let fitted = false;

function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

onMounted(async () => {
  L = (await import('leaflet')).default;
  map = L.map(el.value!, { zoomControl: true, attributionControl: true, worldCopyJump: true }).setView([20.6, 78.9], 4);
  L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png', {
    maxZoom: 19,
    subdomains: 'abcd',
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> &copy; <a href="https://carto.com/attributions">CARTO</a>',
  }).addTo(map);
  layer = L.layerGroup().addTo(map);
  map.on('click', (e: LeafletMouseEvent) => {
    if (props.picking) emit('pick', Number(e.latlng.lat.toFixed(6)), Number(e.latlng.lng.toFixed(6)));
  });
  render();
});

watch(() => props.sites, render, { deep: true });
watch(
  () => props.picking,
  (p) => el.value && (el.value.style.cursor = p ? 'crosshair' : ''),
);
watch(
  () => props.selectedId,
  (id) => {
    const s = props.sites.find((x) => x.id === id);
    if (map && s?.latitude != null) map.flyTo([s.latitude, s.longitude!], Math.max(map.getZoom(), 9), { duration: 0.6 });
  },
);
onBeforeUnmount(() => map?.remove());
</script>

<template>
  <div ref="el" class="sitemap" :style="{ height: height ?? '420px' }" />
</template>

<style scoped>
.sitemap {
  width: 100%;
  border-radius: var(--radius);
  overflow: hidden;
  z-index: 0;
}
</style>
