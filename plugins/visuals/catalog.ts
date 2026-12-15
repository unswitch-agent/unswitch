// Vercel `@json-render/core` component catalog for Unswitch Visuals.
// Shared between the Node runtime (validation + prompt generation) and React frontend (registry).
// Contains zero React/DOM imports so both tsconfig.json and tsconfig.server.json compile cleanly.

import { defineCatalog } from "@json-render/core";
import { schema } from "@json-render/react/schema";
import { CARD_CATALOG_META, RESPONSE_CARD_SCHEMAS } from "@unswitch/cards/core";
import { z } from "zod";
import { VISUAL_HUES, VISUAL_TONES } from "../../shared/types/visual.ts";

const HueEnum = z.enum(VISUAL_HUES);
const ToneEnum = z.enum(VISUAL_TONES);

const SafeHue = z.preprocess((v) => {
  if (typeof v !== "string") return undefined;
  const k = v.trim().toLowerCase();
  return (VISUAL_HUES as readonly string[]).includes(k) ? k : undefined;
}, HueEnum.optional());

const SafeTone = z.preprocess((v) => {
  if (typeof v !== "string") return undefined;
  const k = v.trim().toLowerCase();
  return (VISUAL_TONES as readonly string[]).includes(k) ? k : undefined;
}, ToneEnum.optional());

const CoercedText = (max: number) =>
  z.preprocess(
    (v) => {
      if (typeof v === "number" && Number.isFinite(v)) return String(v);
      if (typeof v === "string") return v.replace(/\r\n?/g, "\n").trim().slice(0, max);
      return "";
    },
    z.string().min(1).max(max),
  );

const OptText = (max: number) =>
  z.preprocess((v) => {
    if (typeof v === "number" && Number.isFinite(v)) return String(v).slice(0, max);
    if (typeof v === "string") {
      const s = v.replace(/\r\n?/g, "\n").trim().slice(0, max);
      return s || undefined;
    }
    return undefined;
  }, z.string().max(max).optional());

const FiniteNum = z.preprocess((v) => {
  if (typeof v === "number") return Number.isFinite(v) ? v : Number.NaN;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v.trim().replace(/,/g, ""));
    return Number.isFinite(n) ? n : Number.NaN;
  }
  return Number.NaN;
}, z.number().finite());

const NullableFiniteNum = z.preprocess((v) => {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string") {
    const n = Number(v.trim().replace(/,/g, ""));
    return Number.isFinite(n) ? n : null;
  }
  return null;
}, z.number().finite().nullable());

const MarkLineSchema = z.object({
  label: CoercedText(48),
  value: FiniteNum,
  hue: SafeHue,
  tone: SafeTone,
});

export const StackPropsSchema = z.object({
  direction: z.enum(["vertical", "horizontal"]).optional(),
  gap: z.enum(["sm", "md", "lg"]).optional(),
});

export const GridPropsSchema = z.object({
  columns: z.number().int().min(1).max(4).optional(),
  gap: z.enum(["sm", "md", "lg"]).optional(),
});

export const SectionPropsSchema = z.object({
  title: OptText(100),
  subtitle: OptText(180),
  divider: z.boolean().optional(),
});

export const MetricCardPropsSchema = z.object({
  label: CoercedText(80),
  value: CoercedText(60),
  delta: OptText(40),
  trend: z.enum(["up", "down", "flat"]).optional(),
  tone: SafeTone,
  hue: SafeHue,
  note: OptText(140),
});

export const LineChartPropsSchema = z.object({
  title: OptText(100),
  subtitle: OptText(180),
  labels: z.array(CoercedText(40)).min(2).max(120),
  unit: OptText(24),
  yMin: FiniteNum.optional(),
  yMax: FiniteNum.optional(),
  height: z.number().int().min(180).max(460).optional(),
  series: z
    .array(
      z.object({
        name: CoercedText(60),
        hue: SafeHue,
        dashed: z.boolean().optional(),
        area: z.boolean().optional(),
        smooth: z.boolean().optional(),
        values: z.array(NullableFiniteNum).min(2).max(120),
      }),
    )
    .min(1)
    .max(6),
  markLines: z.array(MarkLineSchema).max(6).optional(),
});

export const BarChartPropsSchema = z.object({
  title: OptText(100),
  subtitle: OptText(180),
  orientation: z.enum(["horizontal", "vertical"]).optional(),
  stacked: z.boolean().optional(),
  unit: OptText(24),
  height: z.number().int().min(180).max(480).optional(),
  /** Single-series bars: [{ label, value, hue?, tone? }] */
  bars: z
    .array(
      z.object({
        label: CoercedText(80),
        value: FiniteNum,
        hue: SafeHue,
        tone: SafeTone,
      }),
    )
    .max(24)
    .optional(),
  /** Multi-series grouped or stacked bars: labels + series */
  labels: z.array(CoercedText(48)).max(24).optional(),
  series: z
    .array(
      z.object({
        name: CoercedText(60),
        hue: SafeHue,
        values: z.array(FiniteNum).min(1).max(24),
      }),
    )
    .max(6)
    .optional(),
  markLines: z.array(MarkLineSchema).max(4).optional(),
});

export const DonutChartPropsSchema = z.object({
  title: OptText(100),
  subtitle: OptText(180),
  centerLabel: OptText(40),
  centerValue: OptText(40),
  unit: OptText(24),
  slices: z
    .array(
      z.object({
        label: CoercedText(80),
        value: FiniteNum.refine((n) => n > 0, "Slice value must be > 0"),
        hue: SafeHue,
      }),
    )
    .min(1)
    .max(12),
});

export const CandlestickChartPropsSchema = z.object({
  title: OptText(100),
  subtitle: OptText(180),
  unit: OptText(24),
  height: z.number().int().min(220).max(460).optional(),
  dates: z.array(CoercedText(40)).min(2).max(120),
  /** Each entry is [open, close, low, high]. */
  candles: z.array(z.tuple([FiniteNum, FiniteNum, FiniteNum, FiniteNum])).min(2).max(120),
  overlays: z
    .array(
      z.object({
        name: CoercedText(60),
        hue: SafeHue,
        dashed: z.boolean().optional(),
        values: z.array(NullableFiniteNum).min(2).max(120),
      }),
    )
    .max(4)
    .optional(),
  markLines: z.array(MarkLineSchema).max(4).optional(),
});

export const ProgressListPropsSchema = z.object({
  title: OptText(100),
  subtitle: OptText(180),
  items: z
    .array(
      z.object({
        label: CoercedText(80),
        value: FiniteNum.transform((n) => Math.max(0, n)),
        max: FiniteNum.refine((n) => n > 0, "Max must be > 0").optional(),
        displayValue: OptText(40),
        hue: SafeHue,
        tone: SafeTone,
        note: OptText(140),
      }),
    )
    .min(1)
    .max(16),
});

export const InfoCardPropsSchema = z.object({
  title: CoercedText(100),
  subtitle: OptText(120),
  badge: OptText(40),
  body: OptText(500),
  hue: SafeHue,
  tone: SafeTone,
  meta: z
    .array(
      z.object({
        label: CoercedText(40),
        value: CoercedText(80),
      }),
    )
    .max(6)
    .optional(),
});

export const TimelinePropsSchema = z.object({
  title: OptText(100),
  subtitle: OptText(180),
  events: z
    .array(
      z.object({
        time: CoercedText(50),
        title: CoercedText(120),
        detail: OptText(240),
        tag: OptText(40),
        status: z.enum(["done", "current", "upcoming", "warn"]).optional(),
        hue: SafeHue,
      }),
    )
    .min(1)
    .max(20),
});

export const FlowGraphPropsSchema = z.object({
  title: OptText(100),
  subtitle: OptText(180),
  direction: z.enum(["TB", "LR"]).optional(),
  nodes: z
    .array(
      z.object({
        id: CoercedText(40),
        label: CoercedText(80),
        detail: OptText(100),
        hue: SafeHue,
        tone: SafeTone,
      }),
    )
    .min(1)
    .max(20),
  edges: z
    .array(
      z.object({
        from: CoercedText(40),
        to: CoercedText(40),
        label: OptText(50),
      }),
    )
    .max(30),
});

export const DataTablePropsSchema = z.object({
  title: OptText(100),
  subtitle: OptText(180),
  columns: z.array(CoercedText(60)).min(1).max(8),
  rows: z.array(z.array(OptText(160).transform((s) => s ?? "")).max(8)).min(1).max(30),
  highlightCol: z.number().int().min(0).max(7).optional(),
});

export const CalloutPropsSchema = z.object({
  title: OptText(100),
  body: CoercedText(500),
  tone: SafeTone,
  hue: SafeHue,
});

export type MetricCardProps = z.infer<typeof MetricCardPropsSchema>;
export type LineChartProps = z.infer<typeof LineChartPropsSchema>;
export type BarChartProps = z.infer<typeof BarChartPropsSchema>;
export type DonutChartProps = z.infer<typeof DonutChartPropsSchema>;
export type CandlestickChartProps = z.infer<typeof CandlestickChartPropsSchema>;
export type FlowGraphProps = z.infer<typeof FlowGraphPropsSchema>;

export const visualCatalog = defineCatalog(schema, {
  components: {
    Stack: {
      props: StackPropsSchema,
      slots: ["default"],
      description: "Flex layout container stacking child elements vertically (default) or horizontally.",
    },
    Grid: {
      props: GridPropsSchema,
      slots: ["default"],
      description: "Mobile-first responsive grid (columns: 1–4, auto-collapses cleanly on phones). Ideal for MetricCard rows or 2-column InfoCard comparisons.",
    },
    Section: {
      props: SectionPropsSchema,
      slots: ["default"],
      description: "Optional titled section grouping children with a clean heading and optional divider.",
    },
    MetricCard: {
      props: MetricCardPropsSchema,
      slots: [],
      description: "Compact KPI headline card with value, optional delta/trend arrow (up/down/flat), semantic tone/hue, and short note.",
    },
    LineChart: {
      props: LineChartPropsSchema,
      slots: [],
      description:
        "Interactive vector SVG multi-series line & area chart (Apache ECharts). Supports overlaid moving averages (`dashed: true`), nullable warmup points (`null`), smooth curves, and horizontal `markLines` (support, resistance, targets).",
    },
    BarChart: {
      props: BarChartPropsSchema,
      slots: [],
      description:
        "Interactive vector SVG bar chart (Apache ECharts). Supports single-series (`bars`) or multi-series grouped/stacked (`labels` + `series`), horizontal (best on mobile) or vertical, plus optional `markLines`.",
    },
    DonutChart: {
      props: DonutChartPropsSchema,
      slots: [],
      description: "Interactive vector SVG donut/ring chart (Apache ECharts) with center highlight and percentage breakdown legend.",
    },
    CandlestickChart: {
      props: CandlestickChartPropsSchema,
      slots: [],
      description:
        "Interactive vector SVG OHLC candlestick chart (Apache ECharts) with optional overlaid moving-average lines (`overlays` with `dashed: true` and nullable warmup points).",
    },
    ProgressList: {
      props: ProgressListPropsSchema,
      slots: [],
      description: "Color-coded progress meters for goals, budgets, utilization, or checklist completion.",
    },
    InfoCard: {
      props: InfoCardPropsSchema,
      slots: ["default"],
      description: "Color-accented summary or comparison card with badge, concise body, and key-value metadata chips.",
    },
    Timeline: {
      props: TimelinePropsSchema,
      slots: [],
      description: "Compact vertical schedule, roadmap, or milestone timeline with status dots (done, current, upcoming, warn).",
    },
    FlowGraph: {
      props: FlowGraphPropsSchema,
      slots: [],
      description: "Directed flowchart, decision tree, or architecture diagram (direction 'TB' or 'LR') with color-tinted nodes and labeled arrows.",
    },
    DataTable: {
      props: DataTablePropsSchema,
      slots: [],
      description: "Compact mobile-scrollable structured data table (use alongside charts, not instead of charts).",
    },
    Callout: {
      props: CalloutPropsSchema,
      slots: [],
      description: "Highlighted insight, takeaway, or warning banner with semantic tone/hue.",
    },
    ChangeSummary: {
      props: RESPONSE_CARD_SCHEMAS.ChangeSummary,
      slots: [],
      description: CARD_CATALOG_META.ChangeSummary.description,
    },
    RecommendationCard: {
      props: RESPONSE_CARD_SCHEMAS.RecommendationCard,
      slots: [],
      description: CARD_CATALOG_META.RecommendationCard.description,
    },
    DecisionCard: {
      props: RESPONSE_CARD_SCHEMAS.DecisionCard,
      slots: [],
      description: CARD_CATALOG_META.DecisionCard.description,
    },
    DraftCard: {
      props: RESPONSE_CARD_SCHEMAS.DraftCard,
      slots: [],
      description: CARD_CATALOG_META.DraftCard.description,
    },
    ProgressTracker: {
      props: RESPONSE_CARD_SCHEMAS.ProgressTracker,
      slots: [],
      description: CARD_CATALOG_META.ProgressTracker.description,
    },
    CitedAnswer: {
      props: RESPONSE_CARD_SCHEMAS.CitedAnswer,
      slots: [],
      description: CARD_CATALOG_META.CitedAnswer.description,
    },
    ReviewThread: {
      props: RESPONSE_CARD_SCHEMAS.ReviewThread,
      slots: [],
      description: CARD_CATALOG_META.ReviewThread.description,
    },
    RadialGauge: {
      props: RESPONSE_CARD_SCHEMAS.RadialGauge,
      slots: [],
      description: CARD_CATALOG_META.RadialGauge.description,
    },
    ComparisonBars: {
      props: RESPONSE_CARD_SCHEMAS.ComparisonBars,
      slots: [],
      description: CARD_CATALOG_META.ComparisonBars.description,
    },
  },
  actions: {},
});

export type VisualComponentName = keyof typeof visualCatalog.data.components;
