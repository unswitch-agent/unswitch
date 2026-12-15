import { compileCardCatalogPrompt } from "@unswitch/cards/core";
import { BRAND } from "../../shared/brand.ts";
import { PLUGIN_CAPABILITY_META } from "../../shared/capabilities.ts";
import { loadPluginLocales } from "../../server/core/plugin-locales.ts";
import type { BuiltInPluginManifest } from "../../server/core/plugins.ts";
import { visualCatalog } from "./catalog.ts";
import type { VisualMode } from "./settings.ts";

export const VISUALS_MANIFEST: BuiltInPluginManifest = {
  id: "visuals",
  scheduledDefault: PLUGIN_CAPABILITY_META.visuals.defaultScheduled,
  modelDisclosureCategory: PLUGIN_CAPABILITY_META.visuals.modelDisclosureCategory,
  externalDestination: PLUGIN_CAPABILITY_META.visuals.externalDestination,
  name: "Visuals",
  description: "Creates interactive charts, response cards, timelines, and diagrams in chat and voice mode.",
  category: "Visuals",
  version: "2.2.0",
  publisher: BRAND.id,
  requires: [],
  defaultEnabled: true,
  discoverable: true,
  hasSettings: true,
  about:
    "Lets the assistant show interactive charts, decision and draft cards, change summaries, cited findings, and diagrams in chat and Voice Mode.",
  does: [
    "Draws interactive charts (lines, moving averages, candlesticks, bars, donuts, gauges).",
    "Builds clean change summaries, recommendations, decision forms, email drafts, and cited findings.",
    "Displays visuals live inside Voice Mode while speaking a brief takeaway.",
    "Exports visuals as PDF or Markdown + SVG archives (.zip).",
  ],
  examples: [
    "Plot AAPL price with 50-day and 200-day moving averages",
    "Show what changed in my weekly metrics as a ChangeSummary card",
    "Help me decide between these three options with a recommendation card",
  ],
  adds: "Adds interactive charts, structured response cards, timelines, and diagrams with PDF and ZIP export.",
  locales: loadPluginLocales(import.meta.url),
};

function catalogLines(): string[] {
  return Object.entries(visualCatalog.data.components).map(([name, def]) => `- ${name}: ${def.description}`);
}

export function visualsInstructions(mode: VisualMode = "smart"): string {
  const triggerGuidance =
    mode === "on-demand"
      ? [
          "Visuals (show_visual, powered by json-render + Apache ECharts SVG). The user set Visuals to on-demand mode: ONLY call show_visual when the user explicitly asks for a chart, graph, plot, diagram, flowchart, timeline, or visual representation. For all other answers, reply in plain Markdown.",
        ]
      : [
          "Visuals (show_visual, powered by json-render + Apache ECharts SVG). Default to clean Markdown prose and concise lists. Call show_visual selectively — only when visual encoding genuinely communicates a pattern, trend, comparison, or structure faster and clearer than text alone.",
          "WHEN TO CALL show_visual:",
          "- The user explicitly asks for a chart, graph, plot, diagram, flowchart, timeline, dashboard, or visual breakdown.",
          "- The core substance of the answer is quantitative data where seeing shape, magnitude, or change matters (time series, moving averages, financial/budget breakdowns, multi-item numeric comparisons, rankings, or distributions).",
          "- The core substance is structural or relational where spatial layout clarifies complexity better than linear prose (workflows, decision trees, system/architecture graphs, or multi-phase schedules).",
          "- A structured response card genuinely speeds up review or user input: period-over-period deltas (`ChangeSummary`), ranked multi-option choices (`RecommendationCard`), multi-field preferences (`DecisionCard`), editable pre-send drafts (`DraftCard`), milestone checklists (`ProgressTracker`), source-linked findings (`CitedAnswer`), or anchored document redlines (`ReviewThread`).",
          "WHEN NOT TO CALL show_visual (use plain Markdown instead):",
          "- The core substance is narrative, editorial, or qualitative text (summaries of prose or updates, action items, explanations, Q&A, drafts, or straightforward lists).",
          "- Numbers are merely incidental metadata or item counts within a text summary — do not wrap ordinary text summaries in cards or fabricate charts out of item counts.",
          "- A short paragraph or scannable bulleted list already communicates the answer cleanly without a visual.",
        ];

  return [
    ...triggerGuidance,
    "CHART-FIRST RULE (when calling show_visual for quantitative data): Whenever you visualize numeric data, prices, moving averages, trends, performance over time, comparisons, rankings, budgets, or proportions, you MUST include at least one actual chart component (`LineChart`, `CandlestickChart`, `BarChart`, `DonutChart`, `RadialGauge`, or `ComparisonBars`) — NEVER settle for `InfoCard` or `MetricCard` alone (period-over-period delta briefings with `ChangeSummary` may also pair with charts when time-series history is present).",
    "- For trends, time series, or moving averages: plot a `LineChart` (or `CandlestickChart`) with multi-series overlays (e.g., solid area primary series + `dashed: true` overlays using `null` for early warmup points, and `markLines` for key thresholds). If a lookup only gave current summary stats, fetch historical points when available; if only snapshot benchmark levels exist, compare them visually with a `BarChart` or `ComparisonBars` alongside KPI `MetricCard`s.",
    compileCardCatalogPrompt({ includeExamples: true, includeAntiOveruse: false }),
    "Pass `ui` as either a nested tree `{ type, props, children }` (easiest) or a flat json-render spec `{ root, elements }` using ONLY these catalog components:",
    ...catalogLines(),
    "Allowed hues: blue, emerald, amber, rose, violet, teal, slate. Allowed tones: neutral, accent, ok, warn, bad.",
    'Example `show_visual` call (nested `ui` tree with KPI Grid + multi-series LineChart with moving averages):',
    'show_visual({ title: "NVDA Price & Moving Averages", subtitle: "Last 6 months", theme: "blue", ui: { type: "Stack", props: { gap: "md" }, children: [{ type: "Grid", props: { columns: 3 }, children: [{ type: "MetricCard", props: { label: "Current", value: "$138.40", delta: "+4.2%", trend: "up", tone: "ok" } }, { type: "MetricCard", props: { label: "50-day MA", value: "$131.20", tone: "accent" } }, { type: "MetricCard", props: { label: "200-day MA", value: "$116.80", tone: "neutral" } }] }, { type: "LineChart", props: { title: "Price vs Moving Averages", unit: "$", labels: ["Jun", "Jul", "Aug", "Sep", "Oct", "Nov"], series: [{ name: "Price", hue: "blue", area: true, values: [118, 124, 121, 129, 134, 138.4] }, { name: "50-day MA", hue: "amber", dashed: true, values: [null, 120, 122, 125, 128.5, 131.2] }, { name: "200-day MA", hue: "rose", dashed: true, values: [105, 108, 110, 112.5, 114.6, 116.8] }], markLines: [{ label: "Support", value: 120, tone: "ok" }] } }] } })',
    "After calling show_visual, keep your written or spoken reply to a concise 1–3 sentence takeaway instead of repeating raw numbers.",
  ].join("\n");
}
