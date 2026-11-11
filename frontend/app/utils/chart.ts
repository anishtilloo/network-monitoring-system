// Shared ECharts styling so every chart reads as one system on the dark theme.
const css = (name: string, fallback: string) =>
  typeof window === 'undefined' ? fallback : getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;

export const palette = () => ({
  rx: css('--rx', '#38bdf8'),
  tx: css('--tx', '#a78bfa'),
  cpu: css('--cpu', '#f5a524'),
  mem: css('--mem', '#34d399'),
  lat: css('--lat', '#f472b6'),
  ok: css('--ok', '#22c55e'),
  crit: css('--crit', '#f04438'),
  warn: css('--warn', '#f5a524'),
  idle: css('--idle', '#64748b'),
  text: css('--text-2', '#a9b5c3'),
  muted: css('--muted', '#7a8899'),
  grid: css('--border', '#222c39'),
  surface: css('--surface-2', '#161e28'),
});

export function baseAxes(yFormatter: (v: number) => string, opts: { yMax?: number } = {}) {
  const p = palette();
  return {
    grid: { left: 8, right: 12, top: 36, bottom: 8, containLabel: true },
    tooltip: {
      trigger: 'axis',
      backgroundColor: p.surface,
      borderColor: p.grid,
      textStyle: { color: '#e6ecf2', fontSize: 12 },
      axisPointer: { type: 'line', lineStyle: { color: p.muted, type: 'dashed' } },
      valueFormatter: (v: number) => (v == null ? '—' : yFormatter(v)),
    },
    legend: { top: 0, right: 0, icon: 'roundRect', itemWidth: 10, itemHeight: 4, textStyle: { color: p.text, fontSize: 12 } },
    xAxis: {
      type: 'time',
      axisLine: { lineStyle: { color: p.grid } },
      axisTick: { show: false },
      axisLabel: { color: p.muted, fontSize: 11, hideOverlap: true },
      splitLine: { show: false },
    },
    yAxis: {
      type: 'value',
      max: opts.yMax,
      axisLabel: { color: p.muted, fontSize: 11, formatter: (v: number) => yFormatter(v) },
      splitLine: { lineStyle: { color: p.grid, type: 'dashed' } },
    },
  };
}

export function lineSeries(name: string, color: string, data: [string, number | null][], area = true) {
  return {
    name,
    type: 'line',
    showSymbol: false,
    smooth: 0.25,
    connectNulls: false,
    lineStyle: { width: 2, color },
    itemStyle: { color },
    areaStyle: area
      ? {
          color: {
            type: 'linear',
            x: 0,
            y: 0,
            x2: 0,
            y2: 1,
            colorStops: [
              { offset: 0, color: color + '55' },
              { offset: 1, color: color + '00' },
            ],
          },
        }
      : undefined,
    data,
  };
}
