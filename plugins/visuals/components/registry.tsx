import { cn } from "@/design/ui";
import { defineRegistry } from "@json-render/react";
import {
  ChangeSummary,
  CitedAnswer,
  ComparisonBars,
  DecisionCard,
  DraftCard,
  ProgressTracker,
  RadialGauge,
  RecommendationCard,
  ReviewThread,
} from "@unswitch/cards/response";
import type { VisualHue } from "@shared/types";
import { AlertTriangle, ArrowDownRight, ArrowUpRight, Check, Info, Minus } from "lucide-react";
import { createContext, useContext, useMemo } from "react";
import { visualCatalog } from "../catalog";
import { buildBarOption, buildCandlestickOption, buildDonutOption, buildLineOption } from "../charts";
import { EChartView, useIsDarkTheme } from "./EChartView";
import { NodeGraph } from "./NodeGraph";
import { formatVisualValue, hueAt, hueSwatch, resolveSwatch, toneSwatch, type VisualSwatch } from "./palette";

export interface VisualRenderContextValue {
  theme?: VisualHue;
  printMode?: boolean;
  /** True when a single @unswitch/cards card is the sole root inside VisualInline's outer frame. */
  framelessSingleCard?: boolean;
}

export const VisualRenderContext = createContext<VisualRenderContextValue>({});

function useVisualCtx() {
  return useContext(VisualRenderContext);
}

function ChartHeader({ title, subtitle }: { title?: string; subtitle?: string }) {
  if (!title && !subtitle) return null;
  return (
    <div className="mb-2 min-w-0">
      {title && <h4 className="text-[0.875rem] font-semibold tracking-tight text-ink">{title}</h4>}
      {subtitle && <p className="mt-0.5 text-xs text-ink-3">{subtitle}</p>}
    </div>
  );
}

function timelineSwatch(status: string | undefined, hue: VisualHue | undefined, theme: VisualHue | undefined): VisualSwatch {
  if (hue) return hueSwatch(hue);
  switch (status) {
    case "done":
      return toneSwatch("ok");
    case "warn":
      return toneSwatch("warn");
    case "current":
      return theme ? hueSwatch(theme) : toneSwatch("accent");
    default:
      return toneSwatch("neutral");
  }
}

export const { registry: visualRegistry } = defineRegistry(visualCatalog, {
  components: {
    Stack: ({ props, children }) => {
      const gap = props.gap === "sm" ? "gap-2.5" : props.gap === "lg" ? "gap-5" : "gap-3.5";
      const dir = props.direction === "horizontal" ? "flex-col @sm:flex-row @sm:items-start" : "flex-col";
      return <div className={cn("flex min-w-0", dir, gap)}>{children}</div>;
    },

    Grid: ({ props, children }) => {
      const cols = props.columns ?? 2;
      const gap = props.gap === "sm" ? "gap-2" : props.gap === "lg" ? "gap-4" : "gap-2.5";
      const colsClass =
        cols === 1
          ? "grid-cols-1"
          : cols === 2
            ? "grid-cols-1 @sm:grid-cols-2"
            : cols === 3
              ? "grid-cols-2 @md:grid-cols-3"
              : "grid-cols-2 @lg:grid-cols-4";
      return <div className={cn("grid min-w-0", colsClass, gap)}>{children}</div>;
    },

    Section: ({ props, children }) => (
      <section className={cn("min-w-0 space-y-2.5", props.divider && "border-t border-line pt-4")}>
        <ChartHeader title={props.title} subtitle={props.subtitle} />
        {children}
      </section>
    ),

    MetricCard: ({ props }) => {
      const { theme } = useVisualCtx();
      const swatch = resolveSwatch({ hue: props.hue, tone: props.tone, fallbackHue: props.hue ?? (props.tone ? undefined : theme) });
      const hasTint = Boolean(props.hue || (props.tone && props.tone !== "neutral"));
      const TrendIcon = props.trend === "up" ? ArrowUpRight : props.trend === "down" ? ArrowDownRight : props.trend === "flat" ? Minus : null;

      return (
        <div
          className="visual-print-avoid-break flex min-w-0 flex-col justify-between rounded-xl border p-3 transition-colors"
          style={{
            background: hasTint ? swatch.soft : "var(--sunken)",
            borderColor: hasTint ? swatch.border : "var(--line)",
          }}
        >
          <span className="truncate text-xs font-medium text-ink-2">{props.label}</span>
          <div className="mt-1.5 flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <span className="text-xl font-bold tracking-tight text-ink tabular-nums @sm:text-2xl">{props.value}</span>
            {props.delta && (
              <span
                className="inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[0.6875rem] font-semibold tabular-nums"
                style={{
                  background: hasTint ? "color-mix(in oklab, var(--surface) 74%, transparent)" : swatch.soft,
                  color: swatch.text,
                }}
              >
                {TrendIcon && <TrendIcon className="size-3 shrink-0" aria-hidden />}
                {props.delta}
              </span>
            )}
          </div>
          {props.note && <p className="mt-1.5 line-clamp-2 text-xs leading-snug text-ink-3">{props.note}</p>}
        </div>
      );
    },

    LineChart: ({ props }) => {
      const { theme, printMode } = useVisualCtx();
      const dark = useIsDarkTheme(printMode);
      const option = useMemo(() => buildLineOption(props, dark, theme, Boolean(printMode)), [props, dark, theme, printMode]);
      return (
        <div className="visual-print-avoid-break min-w-0 rounded-xl border border-line bg-surface p-3 sm:p-3.5">
          <ChartHeader title={props.title} subtitle={props.subtitle} />
          <EChartView option={option} height={props.height ?? 260} label={props.title || "Line chart"} printMode={printMode} />
        </div>
      );
    },

    BarChart: ({ props }) => {
      const { theme, printMode } = useVisualCtx();
      const dark = useIsDarkTheme(printMode);
      const count = props.bars?.length ?? props.labels?.length ?? 5;
      const autoH = props.orientation === "vertical" ? 260 : Math.max(190, Math.min(440, count * 38 + 56));
      const option = useMemo(() => buildBarOption(props, dark, theme, Boolean(printMode)), [props, dark, theme, printMode]);
      return (
        <div className="visual-print-avoid-break min-w-0 rounded-xl border border-line bg-surface p-3 sm:p-3.5">
          <ChartHeader title={props.title} subtitle={props.subtitle} />
          <EChartView option={option} height={props.height ?? autoH} label={props.title || "Bar chart"} printMode={printMode} />
        </div>
      );
    },

    DonutChart: ({ props }) => {
      const { printMode } = useVisualCtx();
      const dark = useIsDarkTheme(printMode);
      const total = useMemo(() => props.slices.reduce((sum, s) => sum + s.value, 0), [props.slices]);
      const option = useMemo(() => buildDonutOption(props, dark, Boolean(printMode)), [props, dark, printMode]);
      const centerVal = props.centerValue ?? formatVisualValue(total, props.unit);

      return (
        <div className="visual-print-avoid-break min-w-0 rounded-xl border border-line bg-surface p-3 sm:p-3.5">
          <ChartHeader title={props.title} subtitle={props.subtitle} />
          <div className="flex flex-col items-center gap-4 @sm:flex-row @sm:items-center">
            <div className="relative w-44 shrink-0">
              <EChartView option={option} height={176} label={props.title || "Donut chart"} printMode={printMode} />
              <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center px-8 text-center">
                <span className="max-w-full truncate text-base font-bold text-ink tabular-nums">{centerVal}</span>
                {props.centerLabel && <span className="mt-0.5 max-w-full truncate text-[0.6875rem] text-ink-3">{props.centerLabel}</span>}
              </div>
            </div>
            <ul className="w-full min-w-0 flex-1 space-y-1.5">
              {props.slices.map((s, i) => {
                const sw = hueSwatch(hueAt(i, s.hue));
                const pct = total > 0 ? Math.round((s.value / total) * 100) : 0;
                return (
                  <li key={`${i}:${s.label}`} className="flex items-center gap-2.5 rounded-lg px-2 py-1 text-xs @sm:text-[0.8125rem]">
                    <span className="size-2.5 shrink-0 rounded-full" style={{ background: sw.solid }} aria-hidden />
                    <span className="min-w-0 flex-1 truncate font-medium text-ink">{s.label}</span>
                    <span className="shrink-0 font-semibold text-ink tabular-nums">{formatVisualValue(s.value, props.unit)}</span>
                    <span className="w-9 shrink-0 text-right text-ink-3 tabular-nums">{pct}%</span>
                  </li>
                );
              })}
            </ul>
          </div>
        </div>
      );
    },

    CandlestickChart: ({ props }) => {
      const { printMode } = useVisualCtx();
      const dark = useIsDarkTheme(printMode);
      const option = useMemo(() => buildCandlestickOption(props, dark, Boolean(printMode)), [props, dark, printMode]);
      return (
        <div className="visual-print-avoid-break min-w-0 rounded-xl border border-line bg-surface p-3 sm:p-3.5">
          <ChartHeader title={props.title} subtitle={props.subtitle} />
          <EChartView option={option} height={props.height ?? 290} label={props.title || "Candlestick chart"} printMode={printMode} />
        </div>
      );
    },

    ProgressList: ({ props }) => {
      const { theme } = useVisualCtx();
      return (
        <div className="visual-print-avoid-break min-w-0 space-y-3 rounded-xl border border-line bg-surface p-3.5">
          <ChartHeader title={props.title} subtitle={props.subtitle} />
          {props.items.map((item, i) => {
            const max = item.max ?? 100;
            const pct = Math.max(0, Math.min(100, Math.round((item.value / max) * 100)));
            const swatch = resolveSwatch({ hue: item.hue, tone: item.tone, fallbackHue: theme ?? hueAt(i) });
            const readout = item.displayValue ?? `${formatVisualValue(item.value)} / ${formatVisualValue(max)}`;
            return (
              <div key={`${i}:${item.label}`} className="min-w-0">
                <div className="mb-1.5 flex items-baseline justify-between gap-3 text-xs @sm:text-[0.8125rem]">
                  <span className="min-w-0 truncate font-medium text-ink">{item.label}</span>
                  <span className="shrink-0 tabular-nums">
                    <span className="font-semibold text-ink">{readout}</span>
                    <span className="ml-1.5 text-ink-3">({pct}%)</span>
                  </span>
                </div>
                <div
                  className="h-2.5 w-full overflow-hidden rounded-full bg-sunken"
                  role="progressbar"
                  aria-label={item.label}
                  aria-valuenow={Math.round(item.value)}
                  aria-valuemin={0}
                  aria-valuemax={Math.round(max)}
                >
                  <div className="h-full rounded-full transition-all duration-300" style={{ width: `${Math.max(pct > 0 ? 2 : 0, pct)}%`, background: swatch.solid }} />
                </div>
                {item.note && <p className="mt-1 text-xs leading-snug text-ink-3">{item.note}</p>}
              </div>
            );
          })}
        </div>
      );
    },

    InfoCard: ({ props, children }) => {
      const { theme } = useVisualCtx();
      const hasTint = Boolean(props.hue || (props.tone && props.tone !== "neutral"));
      const swatch = resolveSwatch({ hue: props.hue, tone: props.tone, fallbackHue: theme });
      return (
        <article
          className="visual-print-avoid-break flex min-w-0 flex-col rounded-xl border bg-surface p-3.5 shadow-soft"
          style={{
            borderColor: hasTint ? swatch.border : "var(--line)",
            borderLeftWidth: "3px",
            borderLeftColor: hasTint ? swatch.solid : "var(--line-strong)",
          }}
        >
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              <h4 className="text-sm font-semibold leading-snug text-ink">{props.title}</h4>
              {props.subtitle && <p className="mt-0.5 text-xs text-ink-3">{props.subtitle}</p>}
            </div>
            {props.badge && (
              <span className="shrink-0 rounded-full px-2 py-0.5 text-[0.6875rem] font-semibold" style={{ background: swatch.soft, color: swatch.text }}>
                {props.badge}
              </span>
            )}
          </div>
          {props.body && <p className="mt-2 text-[0.8125rem] leading-relaxed whitespace-pre-line text-ink-2">{props.body}</p>}
          {children && <div className="mt-2.5">{children}</div>}
          {props.meta && props.meta.length > 0 && (
            <dl className="mt-2.5 flex flex-wrap gap-1.5 border-t border-line pt-2.5">
              {props.meta.map((m, mi) => (
                <div key={`${mi}:${m.label}`} className="inline-flex max-w-full items-baseline gap-1 rounded-md bg-sunken px-2 py-0.5 text-[0.75rem]">
                  <dt className="shrink-0 text-ink-3">{m.label}:</dt>
                  <dd className="truncate font-medium text-ink">{m.value}</dd>
                </div>
              ))}
            </dl>
          )}
        </article>
      );
    },

    Timeline: ({ props }) => {
      const { theme } = useVisualCtx();
      return (
        <div className="visual-print-avoid-break min-w-0 rounded-xl border border-line bg-surface p-3.5">
          <ChartHeader title={props.title} subtitle={props.subtitle} />
          <ol className="relative space-y-3 pl-6">
            <span className="pointer-events-none absolute top-2 bottom-2 left-[0.5625rem] w-px bg-line-strong" aria-hidden />
            {props.events.map((event, i) => {
              const swatch = timelineSwatch(event.status, event.hue, theme);
              const isCurrent = event.status === "current";
              const isDone = event.status === "done";
              const isWarn = event.status === "warn";
              return (
                <li key={`${i}:${event.time}:${event.title}`} className="visual-print-avoid-break relative min-w-0">
                  <span
                    className="absolute top-1 -left-6 grid size-5 place-items-center rounded-full border-2 bg-surface"
                    style={{
                      borderColor: swatch.solid,
                      background: isDone || isWarn ? swatch.solid : isCurrent ? swatch.soft : "var(--surface)",
                      color: isDone || isWarn ? "#ffffff" : swatch.solid,
                    }}
                    aria-hidden
                  >
                    {isDone ? (
                      <Check className="size-3" strokeWidth={3} />
                    ) : isWarn ? (
                      <AlertTriangle className="size-2.5" strokeWidth={2.6} />
                    ) : isCurrent ? (
                      <span className="size-2 rounded-full" style={{ background: swatch.solid }} />
                    ) : null}
                  </span>
                  <div className="rounded-xl border border-line bg-sunken/70 px-3 py-2.5">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="text-xs font-semibold tabular-nums" style={{ color: isCurrent || isWarn || event.hue ? swatch.text : "var(--ink-2)" }}>
                        {event.time}
                      </span>
                      {event.tag && (
                        <span className="rounded-full px-2 py-0.5 text-[0.6875rem] font-semibold" style={{ background: swatch.soft, color: swatch.text }}>
                          {event.tag}
                        </span>
                      )}
                    </div>
                    <p className="mt-0.5 text-sm font-medium text-ink">{event.title}</p>
                    {event.detail && <p className="mt-0.5 text-xs leading-relaxed text-ink-2">{event.detail}</p>}
                  </div>
                </li>
              );
            })}
          </ol>
        </div>
      );
    },

    FlowGraph: ({ props }) => {
      const { theme } = useVisualCtx();
      return (
        <div className="visual-print-avoid-break min-w-0 rounded-xl border border-line bg-surface p-3.5">
          <ChartHeader title={props.title} subtitle={props.subtitle} />
          <NodeGraph
            block={{
              type: "graph",
              title: props.title,
              subtitle: props.subtitle,
              direction: props.direction ?? "TB",
              nodes: props.nodes,
              edges: props.edges,
            }}
            theme={theme}
          />
        </div>
      );
    },

    DataTable: ({ props }) => (
      <div className="visual-print-avoid-break min-w-0 rounded-xl border border-line bg-surface p-3.5">
        <ChartHeader title={props.title} subtitle={props.subtitle} />
        <div className="overflow-x-auto rounded-lg border border-line">
          <table className="w-full border-collapse text-xs @sm:text-[0.8125rem]">
            <thead>
              <tr className="bg-sunken">
                {props.columns.map((c, i) => (
                  <th key={`${i}:${c}`} scope="col" className="px-3 py-2 text-left font-semibold whitespace-nowrap text-ink-2">
                    {c}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {props.rows.map((row, ri) => (
                <tr key={ri} className="border-t border-line">
                  {props.columns.map((_, ci) => {
                    const val = row[ci] ?? "";
                    const isNum = /^[+-]?[$€£R\s]*[\d.,]+%?$/.test(val.trim());
                    return (
                      <td
                        key={ci}
                        className={cn(
                          "px-3 py-2 whitespace-nowrap text-ink",
                          isNum && "tabular-nums",
                          props.highlightCol === ci && "font-semibold text-accent",
                        )}
                      >
                        {val}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    ),

    Callout: ({ props }) => {
      const { theme } = useVisualCtx();
      const swatch = resolveSwatch({ hue: props.hue, tone: props.tone ?? "accent", fallbackHue: theme });
      return (
        <div
          className="visual-print-avoid-break flex items-start gap-2.5 rounded-xl border p-3.5 text-sm"
          style={{ background: swatch.soft, borderColor: swatch.border }}
        >
          <Info className="mt-0.5 size-4 shrink-0" style={{ color: swatch.text }} aria-hidden />
          <div className="min-w-0 flex-1">
            {props.title && <p className="font-semibold text-ink">{props.title}</p>}
            <p className={cn("text-[0.8125rem] leading-relaxed text-ink-2", props.title && "mt-0.5")}>{props.body}</p>
          </div>
        </div>
      );
    },

    ChangeSummary: ({ props }) => {
      const { framelessSingleCard } = useVisualCtx();
      return <ChangeSummary {...props} frameless={framelessSingleCard} className="visual-print-avoid-break" />;
    },

    RecommendationCard: ({ props }) => {
      const { framelessSingleCard } = useVisualCtx();
      return <RecommendationCard {...props} frameless={framelessSingleCard} className="visual-print-avoid-break" />;
    },

    DecisionCard: ({ props }) => {
      const { framelessSingleCard } = useVisualCtx();
      return <DecisionCard {...props} frameless={framelessSingleCard} className="visual-print-avoid-break" />;
    },

    DraftCard: ({ props }) => {
      const { framelessSingleCard } = useVisualCtx();
      return <DraftCard {...props} frameless={framelessSingleCard} className="visual-print-avoid-break" />;
    },

    ProgressTracker: ({ props }) => {
      const { framelessSingleCard } = useVisualCtx();
      return <ProgressTracker {...props} frameless={framelessSingleCard} className="visual-print-avoid-break" />;
    },

    CitedAnswer: ({ props }) => {
      const { framelessSingleCard } = useVisualCtx();
      return <CitedAnswer {...props} frameless={framelessSingleCard} className="visual-print-avoid-break" />;
    },

    ReviewThread: ({ props }) => {
      const { framelessSingleCard } = useVisualCtx();
      return <ReviewThread {...props} frameless={framelessSingleCard} className="visual-print-avoid-break" />;
    },

    RadialGauge: ({ props }) => {
      const { framelessSingleCard } = useVisualCtx();
      return <RadialGauge {...props} frameless={framelessSingleCard} className="visual-print-avoid-break" />;
    },

    ComparisonBars: ({ props }) => {
      const { framelessSingleCard } = useVisualCtx();
      return <ComparisonBars {...props} frameless={framelessSingleCard} className="visual-print-avoid-break" />;
    },
  },
});
