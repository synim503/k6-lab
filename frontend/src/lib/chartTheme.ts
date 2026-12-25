import { Chart as ChartJS, type ChartOptions, type Plugin } from 'chart.js';

function syncChartThemeDefaults(isDark: boolean) {
  ChartJS.defaults.color = isDark ? '#94a3b8' : '#64748b';
  ChartJS.defaults.borderColor = isDark ? 'rgba(148, 163, 184, 0.14)' : 'rgba(226, 232, 240, 0.85)';
}

if (typeof document !== 'undefined') {
  const root = document.documentElement;
  syncChartThemeDefaults(root.classList.contains('dark'));
  if (typeof MutationObserver !== 'undefined') {
    const observer = new MutationObserver(() => {
      syncChartThemeDefaults(root.classList.contains('dark'));
    });
    observer.observe(root, { attributes: true, attributeFilter: ['class'] });
  }
}

/** Единая палитра всех интерактивных графиков k6-lab (Нагрузка и Метрики прогона). */
export const UNIFIED_CHART_COLORS = [
  '#6366f1', // indigo
  '#10b981', // emerald
  '#f59e0b', // amber
  '#ef4444', // rose/red
  '#8b5cf6', // violet
  '#06b6d4', // cyan
  '#ec4899', // pink
  '#84cc16', // lime
];

export function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace('#', '').trim();
  if (clean.length !== 6) return hex;
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

const LABEL_WIDTH_CACHE = new Map<string, number>();

function measureLabelWidth(ctx: CanvasRenderingContext2D, text: string): number {
  const key = `${ctx.font}|${text}`;
  const hit = LABEL_WIDTH_CACHE.get(key);
  if (hit !== undefined) return hit;
  const w = ctx.measureText(text).width;
  if (LABEL_WIDTH_CACHE.size > 1000) LABEL_WIDTH_CACHE.clear();
  LABEL_WIDTH_CACHE.set(key, w);
  return w;
}

export interface LinearZoneBand {
  from: number;
  to: number;
  kind: 'init' | 'warmup';
  label: string;
}

export interface LinearStepSpan {
  stepNo: number;
  from: number;
  to: number;
  label?: string;
}

/**
 * Плагин разметки фаз (Инициализация / Прогрев) и ступеней нагрузки (С1, С2, С3...)
 * для линейной шкалы X (в минутах, как в конструкторе нагрузки).
 */
export function createLinearZonesAndStepsPlugin(
  zones: LinearZoneBand[],
  steps: LinearStepSpan[],
  isDark: boolean
): Plugin<'line'> {
  return {
    id: 'k6UnifiedLinearZones',
    beforeDatasetsDraw(chart) {
      const { ctx, chartArea, scales } = chart;
      const xs = scales.x;
      if (!chartArea || !xs) return;

      ctx.save();

      // 1. Зоны инициализации и прогрева
      for (const z of zones) {
        if (z.to <= z.from) continue;
        const x0 = Math.max(chartArea.left, xs.getPixelForValue(z.from));
        const x1 = Math.min(chartArea.right, xs.getPixelForValue(z.to));
        if (x1 <= x0 + 1) continue;

        if (z.kind === 'warmup') {
          ctx.fillStyle = isDark ? 'rgba(245, 158, 11, 0.14)' : 'rgba(245, 158, 11, 0.10)';
          ctx.fillRect(x0, chartArea.top, x1 - x0, chartArea.bottom - chartArea.top);
          ctx.strokeStyle = isDark ? 'rgba(251, 191, 36, 0.65)' : 'rgba(217, 119, 6, 0.55)';
        } else {
          ctx.fillStyle = isDark ? 'rgba(148, 163, 184, 0.12)' : 'rgba(100, 116, 139, 0.10)';
          ctx.fillRect(x0, chartArea.top, x1 - x0, chartArea.bottom - chartArea.top);
          ctx.strokeStyle = isDark ? 'rgba(148, 163, 184, 0.45)' : 'rgba(100, 116, 139, 0.45)';
        }

        ctx.setLineDash([4, 4]);
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x1, chartArea.top);
        ctx.lineTo(x1, chartArea.bottom);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      // 2. Зебра и вертикальные границы ступеней (С1, С2, С3...)
      steps.forEach((st, idx) => {
        if (st.to <= st.from) return;
        const x0 = Math.max(chartArea.left, xs.getPixelForValue(st.from));
        const x1 = Math.min(chartArea.right, xs.getPixelForValue(st.to));
        if (x1 <= x0 + 1) return;

        if (idx % 2 === 1) {
          ctx.fillStyle = isDark ? 'rgba(129, 140, 248, 0.06)' : 'rgba(99, 102, 241, 0.04)';
          ctx.fillRect(x0, chartArea.top, x1 - x0, chartArea.bottom - chartArea.top);
        }

        if (x0 > chartArea.left + 2) {
          ctx.strokeStyle = isDark ? 'rgba(129, 140, 248, 0.42)' : 'rgba(99, 102, 241, 0.34)';
          ctx.setLineDash([3, 3]);
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(x0, chartArea.top);
          ctx.lineTo(x0, chartArea.bottom);
          ctx.stroke();
          ctx.setLineDash([]);
        }
      });

      ctx.restore();
    },
    afterDatasetsDraw(chart) {
      const { ctx, chartArea, scales } = chart;
      const xs = scales.x;
      if (!chartArea || !xs) return;

      ctx.save();
      ctx.font = '600 10px Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
      ctx.textBaseline = 'middle';

      // Подписи зон
      for (const z of zones) {
        if (z.to <= z.from) continue;
        const x0 = Math.max(chartArea.left, xs.getPixelForValue(z.from));
        const x1 = Math.min(chartArea.right, xs.getPixelForValue(z.to));
        const w = x1 - x0;
        const textW = measureLabelWidth(ctx, z.label);
        if (w >= textW + 12) {
          const pillW = textW + 10;
          const pillH = 16;
          const px = x0 + 5;
          const py = chartArea.top + 5;
          ctx.fillStyle =
            z.kind === 'warmup'
              ? isDark
                ? 'rgba(120, 53, 15, 0.85)'
                : 'rgba(254, 243, 199, 0.92)'
              : isDark
                ? 'rgba(30, 41, 59, 0.88)'
                : 'rgba(241, 245, 249, 0.92)';
          ctx.beginPath();
          ctx.roundRect(px, py, pillW, pillH, 4);
          ctx.fill();
          ctx.fillStyle =
            z.kind === 'warmup'
              ? isDark
                ? '#fcd34d'
                : '#b45309'
              : isDark
                ? '#cbd5e1'
                : '#475569';
          ctx.fillText(z.label, px + 5, py + pillH / 2 + 0.5);
        }
      }

      // Плашки ступеней С1, С2, С3...
      if (steps.length >= 2 || (steps.length === 1 && zones.length > 0)) {
        for (const st of steps) {
          if (st.to <= st.from) continue;
          const x0 = Math.max(chartArea.left, xs.getPixelForValue(st.from));
          const x1 = Math.min(chartArea.right, xs.getPixelForValue(st.to));
          const w = x1 - x0;
          if (w < 22) continue;

          const fullText = st.label || `С${st.stepNo}`;
          const shortText = `С${st.stepNo}`;
          const chosen = w >= measureLabelWidth(ctx, fullText) + 14 ? fullText : shortText;
          const tw = measureLabelWidth(ctx, chosen);
          if (w < tw + 8) continue;

          const pillW = tw + 8;
          const pillH = 16;
          const px = x0 + 4;
          const py = chartArea.top + 5;

          ctx.fillStyle = isDark ? 'rgba(49, 46, 129, 0.82)' : 'rgba(238, 242, 255, 0.92)';
          ctx.strokeStyle = isDark ? 'rgba(129, 140, 248, 0.45)' : 'rgba(165, 180, 252, 0.8)';
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.roundRect(px, py, pillW, pillH, 4);
          ctx.fill();
          ctx.stroke();

          ctx.fillStyle = isDark ? '#e0e7ff' : '#4338ca';
          ctx.fillText(chosen, px + 4, py + pillH / 2 + 0.5);
        }
      }

      ctx.restore();
    },
  };
}

export interface CategoryStepSpan {
  stepNo: number;
  fromIdx: number;
  toIdx: number;
  label?: string;
  clippedStart?: boolean;
}

/**
 * Плагин разметки фаз (init / warmup) и ступеней (С1, С2...) для категориальной оси времени
 * на живых графиках прогона (RunDetailPage).
 */
export function createCategoryPhasesAndStepsPlugin(
  phases: string[],
  steps: CategoryStepSpan[],
  isDark: boolean,
  showStepPillsAlways = false
): Plugin<'line'> {
  // Предвычисляем непрерывные сегменты init / warmup один раз, а не на каждый кадр hover (60-120 FPS)
  const phaseSegments: { kind: 'init' | 'warmup'; startIdx: number; endIdx: number }[] = [];
  let idx = 0;
  const maxPhaseIdx = Math.max(0, phases.length - 1);
  while (idx < phases.length) {
    const pKey = phases[idx];
    if (pKey !== 'init' && pKey !== 'warmup') {
      idx++;
      continue;
    }
    let j = idx;
    while (j + 1 < phases.length && phases[j + 1] === pKey) j++;
    phaseSegments.push({ kind: pKey, startIdx: idx, endIdx: Math.min(j + 1, maxPhaseIdx) });
    idx = j + 1;
  }

  return {
    id: 'k6UnifiedCategoryZones',
    beforeDatasetsDraw(chart) {
      const xs = chart.scales?.x;
      const area = chart.chartArea;
      if (!xs || !area) return;
      const ctx = chart.ctx;
      ctx.save();

      // 1. Полосы init / warmup
      for (const seg of phaseSegments) {
        const x0 = Math.max(area.left, xs.getPixelForValue(seg.startIdx));
        const x1 = Math.min(area.right, xs.getPixelForValue(seg.endIdx));
        if (x1 > x0 + 1) {
          ctx.fillStyle =
            seg.kind === 'warmup'
              ? isDark
                ? 'rgba(245, 158, 11, 0.14)'
                : 'rgba(245, 158, 11, 0.10)'
              : isDark
                ? 'rgba(148, 163, 184, 0.12)'
                : 'rgba(100, 116, 139, 0.10)';
          ctx.fillRect(x0, area.top, x1 - x0, area.bottom - area.top);

          ctx.strokeStyle =
            seg.kind === 'warmup'
              ? isDark
                ? 'rgba(251, 191, 36, 0.6)'
                : 'rgba(217, 119, 6, 0.55)'
              : isDark
                ? 'rgba(148, 163, 184, 0.45)'
                : 'rgba(100, 116, 139, 0.45)';
          ctx.setLineDash([4, 4]);
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(x1, area.top);
          ctx.lineTo(x1, area.bottom);
          ctx.stroke();
          ctx.setLineDash([]);
        }
      }

      // 2. Зебра и вертикальные границы ступеней
      steps.forEach((st) => {
        if (st.toIdx < st.fromIdx) return;
        const x0 = Math.max(area.left, xs.getPixelForValue(st.fromIdx));
        const x1 = Math.min(area.right, xs.getPixelForValue(st.toIdx));
        if (x1 > x0 + 1 && st.stepNo % 2 === 0) {
          ctx.fillStyle = isDark ? 'rgba(129, 140, 248, 0.06)' : 'rgba(99, 102, 241, 0.04)';
          ctx.fillRect(x0, area.top, x1 - x0, area.bottom - area.top);
        }
        if (!st.clippedStart && x0 > area.left + 2) {
          ctx.strokeStyle = isDark ? 'rgba(129, 140, 248, 0.42)' : 'rgba(99, 102, 241, 0.34)';
          ctx.setLineDash([3, 3]);
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(x0, area.top);
          ctx.lineTo(x0, area.bottom);
          ctx.stroke();
          ctx.setLineDash([]);
        }
      });

      ctx.restore();
    },
    afterDatasetsDraw(chart) {
      const xs = chart.scales?.x;
      const area = chart.chartArea;
      if (!xs || !area) return;
      const ctx = chart.ctx;
      ctx.save();
      ctx.font = '600 10px Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
      ctx.textBaseline = 'middle';

      for (const seg of phaseSegments) {
        const x0 = Math.max(area.left, xs.getPixelForValue(seg.startIdx));
        const x1 = Math.min(area.right, xs.getPixelForValue(seg.endIdx));
        const title = seg.kind === 'warmup' ? 'Прогрев' : 'Инициализация';
        const tw = measureLabelWidth(ctx, title);
        if (x1 - x0 >= tw + 12) {
          const pillW = tw + 10;
          const pillH = 16;
          const px = x0 + 5;
          const py = area.top + 5;
          ctx.fillStyle =
            seg.kind === 'warmup'
              ? isDark
                ? 'rgba(120, 53, 15, 0.85)'
                : 'rgba(254, 243, 199, 0.92)'
              : isDark
                ? 'rgba(30, 41, 59, 0.88)'
                : 'rgba(241, 245, 249, 0.92)';
          ctx.beginPath();
          ctx.roundRect(px, py, pillW, pillH, 4);
          ctx.fill();
          ctx.fillStyle =
            seg.kind === 'warmup'
              ? isDark
                ? '#fcd34d'
                : '#b45309'
              : isDark
                ? '#cbd5e1'
                : '#475569';
          ctx.fillText(title, px + 5, py + pillH / 2 + 0.5);
        }
      }

      if (steps.length >= 2 || (showStepPillsAlways && steps.length >= 1)) {
        for (const st of steps) {
          if (st.toIdx < st.fromIdx) continue;
          const x0 = Math.max(area.left, xs.getPixelForValue(st.fromIdx));
          const x1 = Math.min(area.right, xs.getPixelForValue(Math.max(st.toIdx, st.fromIdx + 1)));
          const w = x1 - x0;
          const txt = st.label || `С${st.stepNo}`;
          const tw = measureLabelWidth(ctx, txt);
          if (w < tw + 8) continue;

          const pillW = tw + 8;
          const pillH = 16;
          const px = x0 + 4;
          const py = area.top + 5;
          ctx.fillStyle = isDark ? 'rgba(49, 46, 129, 0.82)' : 'rgba(238, 242, 255, 0.92)';
          ctx.strokeStyle = isDark ? 'rgba(129, 140, 248, 0.45)' : 'rgba(165, 180, 252, 0.8)';
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.roundRect(px, py, pillW, pillH, 4);
          ctx.fill();
          ctx.stroke();
          ctx.fillStyle = isDark ? '#e0e7ff' : '#4338ca';
          ctx.fillText(txt, px + 4, py + pillH / 2 + 0.5);
        }
      }

      ctx.restore();
    },
  };
}

/** Базовые единые настройки осей, сетки и тултипов для всех интерактивных графиков (светлая и тёмная тема). */
export function buildUnifiedLineOptions({
  isDark,
  xType = 'category',
  xTitle,
  yTitle,
  stacked = false,
  showBottomLegend = false,
  animate = false,
  pointRadius = 0,
  tooltipTitleCallback,
}: {
  isDark: boolean;
  xType?: 'linear' | 'category';
  xTitle?: string;
  yTitle?: string;
  stacked?: boolean;
  showBottomLegend?: boolean;
  animate?: boolean;
  pointRadius?: number;
  tooltipTitleCallback?: (dataIndex: number, fallbackTitle: string) => string;
}): ChartOptions<'line'> {
  const tickColor = isDark ? '#9fb0c9' : '#64748b';
  const titleColor = isDark ? '#cbd5e1' : '#475569';
  const gridColor = isDark ? 'rgba(148, 163, 184, 0.12)' : 'rgba(226, 232, 240, 0.85)';
  const borderColor = isDark ? 'rgba(148, 163, 184, 0.22)' : 'rgba(203, 213, 225, 0.9)';

  return {
    animation: animate ? { duration: 180 } : false,
    responsive: true,
    maintainAspectRatio: false,
    normalized: true,
    spanGaps: true,
    ...(xType === 'linear' ? { parsing: false as const } : {}),
    interaction: { mode: 'index', intersect: false },
    scales: {
      x:
        xType === 'linear'
          ? {
              type: 'linear',
              min: 0,
              grid: { color: gridColor },
              border: { color: borderColor },
              ticks: { color: tickColor, maxTicksLimit: 12, font: { size: 11 } },
              title: xTitle
                ? { display: true, text: xTitle, color: titleColor, font: { size: 11, weight: 500 } }
                : { display: false },
            }
          : {
              grid: { color: gridColor },
              border: { color: borderColor },
              ticks: { color: tickColor, maxTicksLimit: 10, maxRotation: 0, font: { size: 10 } },
              title: xTitle
                ? { display: true, text: xTitle, color: titleColor, font: { size: 11, weight: 500 } }
                : { display: false },
            },
      y: {
        stacked,
        beginAtZero: true,
        grid: { color: gridColor },
        border: { color: borderColor },
        ticks: { color: tickColor, font: { size: 11 } },
        title: yTitle
          ? { display: true, text: yTitle, color: titleColor, font: { size: 11, weight: 500 } }
          : { display: false },
      },
    },
    plugins: {
      legend: showBottomLegend
        ? {
            display: true,
            position: 'bottom',
            labels: {
              color: isDark ? '#e2e8f0' : '#334155',
              boxWidth: 10,
              boxHeight: 10,
              usePointStyle: true,
              pointStyle: 'rectRounded',
              padding: 14,
              font: { size: 11, weight: 500 },
            },
          }
        : { display: false },
      tooltip: {
        backgroundColor: isDark ? 'rgba(10, 14, 22, 0.96)' : 'rgba(15, 23, 42, 0.94)',
        titleColor: '#f8fafc',
        bodyColor: '#e2e8f0',
        borderColor: isDark ? '#3b4a6b' : '#334155',
        borderWidth: 1,
        padding: 10,
        cornerRadius: 8,
        boxPadding: 4,
        ...(tooltipTitleCallback
          ? {
              callbacks: {
                title(items) {
                  const first = items[0];
                  if (!first) return '';
                  return tooltipTitleCallback(first.dataIndex, first.label || '');
                },
              },
            }
          : {}),
      },
    },
    elements: {
      line: { tension: 0 },
      point: { radius: pointRadius, hoverRadius: Math.max(4, pointRadius + 1.5), hoverBorderWidth: 2 },
    },
  };
}
