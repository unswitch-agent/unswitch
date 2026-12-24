// Apache ECharts (SVG renderer, tree-shaken) chart option builders and pure-JS SSR SVG export.
// Works identically in the browser (interactive tooltips & hover) and in Node / export pipelines
// (deterministic vector SVG string generation for Markdown + SVG `.zip` bundles).

import { BarChart, CandlestickChart, LineChart, PieChart } from "echarts/charts";
import { GridComponent, LegendComponent, MarkLineComponent, TooltipComponent } from "echarts/components";
import * as echarts from "echarts/core";
import { SVGRenderer } from "echarts/renderers";
import { escapeHtml } from "../../shared/format.ts";
import type { VisualHue, VisualTone } from "../../shared/types/visual.ts";
import type { BarChartProps, CandlestickChartProps, DonutChartProps, LineChartProps } from "./catalog.ts";
import { formatCardValue } from "../../shared/cards.ts";
import { hueAt, LIGHT_HUES } from "./components/palette.ts";

echarts.use([LineChart, BarChart, PieChart, CandlestickChart, GridComponent, TooltipComponent, LegendComponent, MarkLineComponent, SVGRenderer]);

export { echarts };

const DARK_HUES: Record<VisualHue, string> = {
  blue: "#6ea2ff",
  emerald: "#58d0a4",
  amber: "#f0bd62",
  rose: "#ff8f93",
  violet: "#b392ff",
  teal: "#4fd1c5",
  slate: "#94a3b8",
};

function palette(dark: boolean) {
  return {
    bg: dark ? "#111a2c" : "#ffffff",
    ink: dark ? "#e8eefb" : "#10213c",
    ink2: dark ? "#a9b6cf" : "#5c6a82",
    ink3: dark ? "#8593ae" : "#66748c",
    line: dark ? "#1f2c45" : "#d8e1ee",
    lineStrong: dark ? "#2e3f61" : "#bcc8da",
    tooltipBg: dark ? "#17223a" : "#ffffff",
    ok: dark ? "#58d0a4" : "#0a7a56",
    warn: dark ? "#f0bd62" : "#b45309",
    bad: dark ? "#ff8f93" : "#d12c38",
    hues: dark ? DARK_HUES : LIGHT_HUES,
  };
}

function colorFor(opts: { hue?: VisualHue; tone?: VisualTone; index?: number; theme?: VisualHue }, dark: boolean): string {
  const p = palette(dark);
  if (opts.tone === "ok") return p.ok;
  if (opts.tone === "warn") return p.warn;
  if (opts.tone === "bad") return p.bad;
  if (opts.tone === "accent") return p.hues.blue;
  if (opts.hue) return p.hues[opts.hue] ?? p.hues.blue;
  if (opts.index === 0 && opts.theme) return p.hues[opts.theme] ?? p.hues.blue;
  return p.hues[hueAt(opts.index ?? 0)];
}

function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace("#", "");
  if (clean.length !== 6) return hex;
  const r = Number.parseInt(clean.slice(0, 2), 16);
  const g = Number.parseInt(clean.slice(2, 4), 16);
  const b = Number.parseInt(clean.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

// Escape interpolated text in ECharts tooltips with shared escapeHtml directly.

function buildMarkLine(markLines: { label: string; value: number; hue?: VisualHue; tone?: VisualTone }[] | undefined, unit: string | undefined, dark: boolean) {
  if (!markLines?.length) return undefined;
  return {
    symbol: ["none", "none"],
    silent: true,
    data: markLines.map((m, i) => {
      const c = colorFor({ hue: m.hue, tone: m.tone, index: i + 3 }, dark);
      return {
        yAxis: m.value,
        lineStyle: { color: c, type: "dashed", width: 1.4 },
        label: {
          formatter: () => `${m.label}: ${formatCardValue(m.value, unit)}`,
          position: "insideEndTop",
          color: c,
          fontSize: 10.5,
          fontWeight: 600,
          fontFamily: "Inter, system-ui, sans-serif",
        },
      };
    }),
  };
}

const FONT = '"Inter Variable", Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';

interface AxisTooltipParam {
  axisValueLabel?: unknown;
  name?: unknown;
  seriesName?: unknown;
  seriesType?: unknown;
  value?: unknown;
  color?: unknown;
}

function formatAxisTooltip(rawParams: unknown, unit: string | undefined): string {
  const list = (Array.isArray(rawParams) ? rawParams : [rawParams]).filter((p): p is AxisTooltipParam => Boolean(p && typeof p === "object"));
  if (!list.length) return "";
  const header = escapeHtml(String(list[0].axisValueLabel ?? list[0].name ?? ""));
  const rows = list.map((item) => {
    const label = escapeHtml(String(item.seriesName ?? item.name ?? ""));
    const rawColor = typeof item.color === "string" && /^#[0-9a-fA-F]{3,8}$/.test(item.color) ? item.color : "#64748b";
    const dot = `<span style="display:inline-block;margin-right:6px;border-radius:50%;width:8px;height:8px;background-color:${rawColor};"></span>`;
    if (item.seriesType === "candlestick" && Array.isArray(item.value) && item.value.length >= 5) {
      const [, o, c, l, h] = item.value as [unknown, number, number, number, number];
      const fmt = (n: unknown) => (typeof n === "number" && Number.isFinite(n) ? escapeHtml(formatCardValue(n, unit)) : "—");
      return `${dot}${label}: O <b>${fmt(o)}</b> · C <b>${fmt(c)}</b> · L <b>${fmt(l)}</b> · H <b>${fmt(h)}</b>`;
    }
    const rawVal = Array.isArray(item.value) ? item.value[item.value.length - 1] : item.value;
    const formatted = typeof rawVal === "number" && Number.isFinite(rawVal) ? escapeHtml(formatCardValue(rawVal, unit)) : "—";
    return label ? `${dot}${label}: <b>${formatted}</b>` : `${dot}<b>${formatted}</b>`;
  });
  return header ? `<div style="font-weight:600;margin-bottom:4px;">${header}</div>${rows.join("<br/>")}` : rows.join("<br/>");
}

function baseTooltip(dark: boolean, trigger: "axis" | "item" = "axis") {
  const p = palette(dark);
  return {
    trigger,
    confine: true,
    backgroundColor: p.tooltipBg,
    borderColor: p.lineStrong,
    borderWidth: 1,
    padding: [8, 12],
    textStyle: { color: p.ink, fontSize: 12, fontFamily: FONT },
  };
}

export function buildLineOption(props: LineChartProps, dark: boolean, theme?: VisualHue, staticExport = false): echarts.EChartsCoreOption {
  const p = palette(dark);
  const showLegend = props.series.length > 1;
  const markLine = buildMarkLine(props.markLines, props.unit, dark);

  return {
    animation: !staticExport,
    animationDuration: 380,
    backgroundColor: staticExport ? p.bg : "transparent",
    textStyle: { fontFamily: FONT, color: p.ink2 },
    tooltip: staticExport
      ? undefined
      : {
          ...baseTooltip(dark, "axis"),
          axisPointer: { type: "line", lineStyle: { color: p.lineStrong, type: "dashed" } },
          formatter: (params: unknown) => formatAxisTooltip(params, props.unit),
        },
    legend: showLegend
      ? {
          top: 0,
          left: 0,
          itemWidth: 14,
          itemHeight: 8,
          itemGap: 14,
          textStyle: { color: p.ink2, fontSize: 11.5, fontFamily: FONT },
        }
      : undefined,
    grid: {
      top: showLegend ? 34 : 14,
      right: 16,
      bottom: 28,
      left: 12,
      outerBoundsMode: "same",
    },
    xAxis: {
      type: "category",
      data: props.labels,
      boundaryGap: false,
      axisLine: { lineStyle: { color: p.line } },
      axisTick: { show: false },
      axisLabel: {
        color: p.ink3,
        fontSize: 11,
        hideOverlap: true,
      },
    },
    yAxis: {
      type: "value",
      scale: props.yMin === undefined && props.yMax === undefined,
      min: props.yMin,
      max: props.yMax,
      splitNumber: 4,
      axisLine: { show: false },
      axisTick: { show: false },
      splitLine: { lineStyle: { color: p.line, type: "dashed" } },
      axisLabel: {
        color: p.ink3,
        fontSize: 11,
        formatter: (val: number) => formatCardValue(val, props.unit),
      },
    },
    series: props.series.map((s, idx) => {
      const color = colorFor({ hue: s.hue, index: idx, theme }, dark);
      const useArea = s.area === true || (s.area !== false && !s.dashed && idx === 0 && props.series.length <= 3);
      return {
        name: s.name,
        type: "line",
        data: s.values.slice(0, props.labels.length),
        connectNulls: false,
        smooth: s.smooth !== false ? 0.25 : false,
        showSymbol: props.labels.length <= 14 && !s.dashed,
        symbolSize: 6,
        itemStyle: { color },
        lineStyle: {
          color,
          width: s.dashed ? 2 : 2.5,
          type: s.dashed ? "dashed" : "solid",
        },
        areaStyle: useArea
          ? {
              color: {
                type: "linear",
                x: 0,
                y: 0,
                x2: 0,
                y2: 1,
                colorStops: [
                  { offset: 0, color: hexToRgba(color, dark ? 0.24 : 0.18) },
                  { offset: 1, color: hexToRgba(color, 0.01) },
                ],
              },
            }
          : undefined,
        ...(idx === 0 && markLine ? { markLine } : {}),
      };
    }),
  };
}

export function buildBarOption(props: BarChartProps, dark: boolean, theme?: VisualHue, staticExport = false): echarts.EChartsCoreOption {
  const p = palette(dark);
  const horizontal = props.orientation !== "vertical";
  const hasMulti = Boolean(props.series?.length && props.labels?.length);
  const categories = hasMulti ? props.labels! : (props.bars ?? []).map((b) => b.label);
  const markLine = buildMarkLine(props.markLines, props.unit, dark);

  const catAxis = {
    type: "category" as const,
    data: categories,
    inverse: horizontal,
    axisLine: { lineStyle: { color: p.line } },
    axisTick: { show: false },
    axisLabel: {
      color: p.ink2,
      fontSize: 11.5,
      width: horizontal ? 110 : 72,
      overflow: "truncate" as const,
      hideOverlap: !horizontal,
    },
  };

  const valAxis = {
    type: "value" as const,
    splitNumber: 4,
    axisLine: { show: false },
    axisTick: { show: false },
    splitLine: { lineStyle: { color: p.line, type: "dashed" } },
    axisLabel: {
      color: p.ink3,
      fontSize: 11,
      formatter: (val: number) => formatCardValue(val, props.unit),
    },
  };

  const series = hasMulti
    ? props.series!.map((s, idx) => {
        const color = colorFor({ hue: s.hue, index: idx, theme }, dark);
        return {
          name: s.name,
          type: "bar" as const,
          stack: props.stacked ? "total" : undefined,
          barMaxWidth: 28,
          data: s.values.slice(0, categories.length),
          itemStyle: {
            color,
            borderRadius: props.stacked ? 0 : horizontal ? [0, 6, 6, 0] : [6, 6, 0, 0],
          },
          ...(idx === 0 && markLine && !horizontal ? { markLine } : {}),
        };
      })
    : [
        {
          type: "bar" as const,
          barMaxWidth: horizontal ? 22 : 34,
          data: (props.bars ?? []).map((b, idx) => ({
            value: b.value,
            itemStyle: {
              color: colorFor({ hue: b.hue, tone: b.tone, index: idx, theme }, dark),
              borderRadius: horizontal ? [0, 6, 6, 0] : [6, 6, 0, 0],
            },
          })),
          label: {
            show: true,
            position: horizontal ? ("right" as const) : ("top" as const),
            color: p.ink,
            fontSize: 11,
            fontWeight: 600,
            fontFamily: FONT,
            formatter: (param: { value?: unknown }) => (typeof param.value === "number" ? formatCardValue(param.value, props.unit) : ""),
          },
          ...(markLine && !horizontal ? { markLine } : {}),
        },
      ];

  return {
    animation: !staticExport,
    animationDuration: 360,
    backgroundColor: staticExport ? p.bg : "transparent",
    textStyle: { fontFamily: FONT, color: p.ink2 },
    tooltip: staticExport
      ? undefined
      : {
          ...baseTooltip(dark, "axis"),
          axisPointer: { type: "shadow" },
          formatter: (params: unknown) => formatAxisTooltip(params, props.unit),
        },
    legend:
      hasMulti && props.series!.length > 1
        ? {
            top: 0,
            left: 0,
            itemWidth: 12,
            itemHeight: 8,
            textStyle: { color: p.ink2, fontSize: 11.5, fontFamily: FONT },
          }
        : undefined,
    grid: {
      top: hasMulti && props.series!.length > 1 ? 34 : 16,
      right: horizontal ? 52 : 16,
      bottom: 22,
      left: 12,
      outerBoundsMode: "same",
    },
    xAxis: horizontal ? valAxis : catAxis,
    yAxis: horizontal ? catAxis : valAxis,
    series,
  };
}

export function buildDonutOption(props: DonutChartProps, dark: boolean, staticExport = false): echarts.EChartsCoreOption {
  const p = palette(dark);

  return {
    animation: !staticExport,
    animationDuration: 380,
    backgroundColor: staticExport ? p.bg : "transparent",
    textStyle: { fontFamily: FONT, color: p.ink2 },
    tooltip: staticExport
      ? undefined
      : {
          ...baseTooltip(dark, "item"),
          formatter: (param: { name?: string; value?: unknown; percent?: number }) => {
            const val = typeof param.value === "number" ? formatCardValue(param.value, props.unit) : "";
            const pct = typeof param.percent === "number" ? `${Math.round(param.percent)}%` : "";
            return `${escapeHtml(String(param.name ?? ""))}: <b>${escapeHtml(val)}</b> (${escapeHtml(pct)})`;
          },
        },
    series: [
      {
        type: "pie",
        radius: ["56%", "82%"],
        center: ["50%", "50%"],
        padAngle: props.slices.length > 1 ? 2 : 0,
        itemStyle: {
          borderRadius: 6,
          borderColor: p.bg,
          borderWidth: 2,
        },
        label: { show: false },
        emphasis: { scale: true, scaleSize: 4 },
        data: props.slices.map((s, idx) => ({
          name: s.label,
          value: s.value,
          itemStyle: { color: colorFor({ hue: s.hue, index: idx }, dark) },
        })),
      },
    ],
  };
}

export function buildCandlestickOption(props: CandlestickChartProps, dark: boolean, staticExport = false): echarts.EChartsCoreOption {
  const p = palette(dark);
  const overlays = props.overlays ?? [];
  const showLegend = overlays.length > 0;
  const markLine = buildMarkLine(props.markLines, props.unit, dark);

  return {
    animation: !staticExport,
    animationDuration: 380,
    backgroundColor: staticExport ? p.bg : "transparent",
    textStyle: { fontFamily: FONT, color: p.ink2 },
    tooltip: staticExport
      ? undefined
      : {
          ...baseTooltip(dark, "axis"),
          axisPointer: { type: "cross", lineStyle: { color: p.lineStrong, type: "dashed" } },
          formatter: (params: unknown) => formatAxisTooltip(params, props.unit),
        },
    legend: showLegend
      ? {
          top: 0,
          left: 0,
          itemWidth: 14,
          itemHeight: 8,
          textStyle: { color: p.ink2, fontSize: 11.5, fontFamily: FONT },
        }
      : undefined,
    grid: {
      top: showLegend ? 34 : 14,
      right: 16,
      bottom: 28,
      left: 12,
      outerBoundsMode: "same",
    },
    xAxis: {
      type: "category",
      data: props.dates,
      axisLine: { lineStyle: { color: p.line } },
      axisTick: { show: false },
      axisLabel: { color: p.ink3, fontSize: 11, hideOverlap: true },
    },
    yAxis: {
      type: "value",
      scale: true,
      splitNumber: 4,
      axisLine: { show: false },
      axisTick: { show: false },
      splitLine: { lineStyle: { color: p.line, type: "dashed" } },
      axisLabel: {
        color: p.ink3,
        fontSize: 11,
        formatter: (val: number) => formatCardValue(val, props.unit),
      },
    },
    series: [
      {
        name: props.title || "Price",
        type: "candlestick",
        data: props.candles.slice(0, props.dates.length),
        itemStyle: {
          color: p.ok,
          color0: p.bad,
          borderColor: p.ok,
          borderColor0: p.bad,
        },
        ...(markLine ? { markLine } : {}),
      },
      ...overlays.map((ov, idx) => {
        const color = colorFor({ hue: ov.hue, index: idx + 1 }, dark);
        return {
          name: ov.name,
          type: "line",
          data: ov.values.slice(0, props.dates.length),
          connectNulls: false,
          smooth: 0.2,
          showSymbol: false,
          itemStyle: { color },
          lineStyle: { color, width: 2, type: ov.dashed ? "dashed" : "solid" },
        };
      }),
    ],
  };
}

/** Renders an ECharts option synchronously to a standalone vector SVG string (zero DOM required). */
export function renderEChartToSvg(option: echarts.EChartsCoreOption, width = 720, height = 320): string {
  const chart = echarts.init(null, null, { renderer: "svg", ssr: true, width, height });
  try {
    chart.setOption(option);
    return chart.renderToSVGString();
  } finally {
    chart.dispose();
  }
}
