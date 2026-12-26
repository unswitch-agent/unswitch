// Exports a validated `@json-render` VisualSpec into:
// 1. Standalone vector `.svg` files for every chart (via Apache ECharts SSR SVG) and FlowGraph.
// 2. A clean portable `report.md` referencing `./charts/<file>.svg` alongside structured Markdown.
// 3. A ready-to-download `.zip` bundle (`report.md` + `charts/*.svg`) compatible with Obsidian,
//    GitHub, Notion, and VS Code.

import {
  RESPONSE_CARD_SCHEMAS,
  comparisonBarsToSvg,
  radialGaugeToSvg,
} from "@unswitch/cards/core";
import { escapeHtml } from "../../shared/format.ts";
import type { VisualHue, VisualRenderElement, VisualSpec } from "../../shared/types/visual.ts";
import {
  BarChartPropsSchema,
  CalloutPropsSchema,
  CandlestickChartPropsSchema,
  DataTablePropsSchema,
  DonutChartPropsSchema,
  FlowGraphPropsSchema,
  InfoCardPropsSchema,
  LineChartPropsSchema,
  MetricCardPropsSchema,
  ProgressListPropsSchema,
  SectionPropsSchema,
  TimelinePropsSchema,
  type FlowGraphProps,
  type MetricCardProps,
} from "./catalog.ts";
import { buildBarOption, buildCandlestickOption, buildDonutOption, buildLineOption } from "./charts.ts";
import { computeGraphLayout, edgeLabelPill, graphViewBox, truncateGraphText } from "./components/graphLayout.ts";
import { LIGHT_HUES } from "./components/palette.ts";
import { formatCardValue } from "../../shared/cards.ts";
import type { renderEChartToSvg } from "./echarts.ts";
import { resolveRenderSpec } from "./validate.ts";
import { buildZip } from "./zip.ts";

export interface ExportSvgFile {
  path: string;
  svg: string;
}

export interface VisualExportBundle {
  markdown: string;
  svgs: ExportSvgFile[];
  zipBytes: Uint8Array;
}

/** Encode punctuation as literal text before combining model values with our Markdown structure. */
function md(value: string): string {
  return value.replace(/[\r\n\u2028\u2029]+/g, " ").trim()
    .replace(/[&<>\\`*_[\](){}|#!~:=@$%]/g, ch => `&#${ch.charCodeAt(0)};`)
    .replace(/\b(www)\./gi, "$1&#46;")
    .replace(/^([-+] |\d+[.)] )/, marker => `&#${marker.charCodeAt(0)};${marker.slice(1)}`);
}

function slug(text: string | undefined, fallback: string): string {
  const clean = (text ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 36);
  return clean || fallback;
}

const GRAPH_HUE_LIGHT: Record<VisualHue, { solid: string; soft: string; border: string }> = {
  blue: { solid: LIGHT_HUES.blue, soft: "#eef4ff", border: "#bfd4fb" },
  emerald: { solid: LIGHT_HUES.emerald, soft: "#eafaf3", border: "#a9e5cf" },
  amber: { solid: LIGHT_HUES.amber, soft: "#fff7e6", border: "#f5d08a" },
  rose: { solid: LIGHT_HUES.rose, soft: "#fff0f3", border: "#f8b8c7" },
  violet: { solid: LIGHT_HUES.violet, soft: "#f4f0ff", border: "#d2c2fb" },
  teal: { solid: LIGHT_HUES.teal, soft: "#ebfbfa", border: "#a6e5e0" },
  slate: { solid: LIGHT_HUES.slate, soft: "#f1f5f9", border: "#cbd5e1" },
};

/** Renders a FlowGraph deterministically into a standalone light-theme vector SVG string. */
export function renderFlowGraphToSvg(props: FlowGraphProps, theme?: VisualHue): string {
  const direction = props.direction ?? "TB";
  const layout = computeGraphLayout({ direction, nodes: props.nodes, edges: props.edges });
  const { viewX, viewY, viewW, viewH } = graphViewBox(direction, layout);

  const edgeSvg = layout.edges
    .map((e) => {
      const dash = e.isBackEdge ? ' stroke-dasharray="4 3"' : "";
      const pill = e.edge.label ? edgeLabelPill(e, e.edge.label) : null;
      const label = pill
        ? `<rect x="${pill.x}" y="${pill.y}" width="${pill.width}" height="18" rx="9" fill="#ffffff" stroke="#d8e1ee" stroke-width="1"/>` +
          `<text x="${e.labelX}" y="${e.labelY + 3.5}" text-anchor="middle" font-size="10" font-weight="500" fill="#5c6a82">${escapeHtml(pill.text)}</text>`
        : "";
      return `<path d="${e.path}" fill="none" stroke="#66748c" stroke-width="1.6"${dash} marker-end="url(#arrow)"/>${label}`;
    })
    .join("");

  const nodeSvg = layout.nodes
    .map((item) => {
      const { node, x, y, width, height } = item;
      const hue: VisualHue =
        node.tone === "ok"
          ? "emerald"
          : node.tone === "warn"
            ? "amber"
            : node.tone === "bad"
              ? "rose"
              : node.hue ?? theme ?? "blue";
      const colors = node.hue || (node.tone && node.tone !== "neutral") ? GRAPH_HUE_LIGHT[hue] : { solid: "#2563eb", soft: "#ffffff", border: "#bcc8da" };
      const cx = x + width / 2;
      const titleY = node.detail ? y + 23 : y + height / 2 + 4.5;
      const detail = node.detail
        ? `<text x="${cx + 2}" y="${y + 42}" text-anchor="middle" font-size="10.5" fill="#5c6a82">${escapeHtml(truncateGraphText(node.detail, 24))}</text>`
        : "";
      return (
        `<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="12" fill="${colors.soft}" stroke="${colors.border}" stroke-width="1.4"/>` +
        `<rect x="${x + 1}" y="${y + 8}" width="3.5" height="${height - 16}" rx="2" fill="${colors.solid}"/>` +
        `<text x="${cx + 2}" y="${titleY}" text-anchor="middle" font-size="12" font-weight="600" fill="#10213c">${escapeHtml(truncateGraphText(node.label, 21))}</text>` +
        detail
      );
    })
    .join("");

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewX} ${viewY} ${viewW} ${viewH}" width="${viewW}" height="${viewH}" style="background:#ffffff;font-family:Inter,-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif">` +
    `<defs><marker id="arrow" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse"><path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="#66748c"/></marker></defs>` +
    edgeSvg +
    nodeSvg +
    `</svg>`
  );
}

function mermaidId(raw: string, index: number): string {
  const safe = raw.replace(/[^a-zA-Z0-9_]/g, "_");
  return `n_${index}_${safe}`;
}

function mermaidLabel(text: string): string {
  return text
    .replace(/[`]/g, "'")
    .replace(/"/g, "'")
    .replace(/[<>|]/g, " ")
    .replace(/[\r\n]+/g, " ")
    .trim();
}

function buildVisualContent(spec: VisualSpec, drawChart?: typeof renderEChartToSvg): { markdown: string; svgs: ExportSvgFile[] } {
  const ui = resolveRenderSpec(spec);
  const svgs: ExportSvgFile[] = [];
  const sections: string[] = [];

  const intro = [`# ${md(spec.title)}`];
  if (spec.subtitle) intro.push("", `> ${md(spec.subtitle)}`);
  if (spec.spokenSummary) intro.push("", md(spec.spokenSummary));
  sections.push(intro.join("\n"));

  if (!ui) {
    return { markdown: `${sections.join("\n\n")}\n`, svgs };
  }

  let chartSeq = 0;
  const visited = new Set<string>();

  const addSvg = (prefix: string, title: string | undefined, svg: string): string => {
    const path = `charts/${prefix}-${++chartSeq}-${slug(title, prefix)}.svg`;
    svgs.push({ path, svg });
    return path;
  };

  const renderMetricRow = (metrics: MetricCardProps[]) => {
    const hasDelta = metrics.some((m) => m.delta);
    const hasNote = metrics.some((m) => m.note);
    const headers = ["Metric", "Value", ...(hasDelta ? ["Change"] : []), ...(hasNote ? ["Note"] : [])];
    const lines = [`| ${headers.join(" | ")} |`, `| ${headers.map(() => "---").join(" | ")} |`];
    for (const m of metrics) {
      lines.push(
        `| ${[md(m.label), `**${md(m.value)}**`, ...(hasDelta ? [md(m.delta ?? "")] : []), ...(hasNote ? [md(m.note ?? "")] : [])].join(" | ")} |`,
      );
    }
    sections.push(lines.join("\n"));
  };

  const walk = (id: string) => {
    if (visited.has(id)) return;
    visited.add(id);
    const el: VisualRenderElement | undefined = ui.elements[id];
    if (!el) return;
    const p = el.props ?? {};
    const children = el.children ?? [];

    switch (el.type) {
      case "Stack": {
        for (const cid of children) walk(cid);
        return;
      }
      case "Grid": {
        // Group consecutive MetricCards in a Grid into one compact KPI table.
        const metricKids = children.map((cid) => ui.elements[cid]).filter((c): c is VisualRenderElement => Boolean(c));
        if (metricKids.length > 0 && metricKids.every((c) => c.type === "MetricCard")) {
          const parsedMetrics = metricKids
            .map((c) => MetricCardPropsSchema.safeParse(c.props))
            .filter((r) => r.success)
            .map((r) => r.data);
          children.forEach((cid) => visited.add(cid));
          if (parsedMetrics.length > 0) renderMetricRow(parsedMetrics);
        } else {
          for (const cid of children) walk(cid);
        }
        return;
      }
      case "Section": {
        const parsed = SectionPropsSchema.safeParse(p);
        if (parsed.success) {
          const sp = parsed.data;
          const h: string[] = [];
          if (sp.title) h.push(`## ${md(sp.title)}`);
          if (sp.subtitle) h.push(`*${md(sp.subtitle)}*`);
          if (h.length) sections.push(h.join("\n\n"));
        }
        for (const cid of children) walk(cid);
        return;
      }
      case "MetricCard": {
        const parsed = MetricCardPropsSchema.safeParse(p);
        if (parsed.success) renderMetricRow([parsed.data]);
        return;
      }
      case "LineChart": {
        const parsed = LineChartPropsSchema.safeParse(p);
        if (!parsed.success) return;
        const lp = parsed.data;
        const lines: string[] = [];
        if (lp.title) lines.push(`## ${md(lp.title)}`);
        if (lp.subtitle) lines.push(`*${md(lp.subtitle)}*`);
        if (drawChart) {
          const opt = buildLineOption(lp, false, spec.theme, true);
          const svgPath = addSvg("line", lp.title, drawChart(opt, 760, lp.height ?? 320));
          lines.push("", `![${md(lp.title || "Line chart")}](./${svgPath})`);
        }
        const headers = ["Point", ...lp.series.map((s) => md(s.name))];
        lines.push("", `| ${headers.join(" | ")} |`, `| ${headers.map(() => "---").join(" | ")} |`);
        for (let i = 0; i < lp.labels.length; i++) {
          const row = [
            md(lp.labels[i]),
            ...lp.series.map((s) => {
              const v = s.values[i];
              return typeof v === "number" && Number.isFinite(v) ? md(formatCardValue(v, lp.unit)) : "—";
            }),
          ];
          lines.push(`| ${row.join(" | ")} |`);
        }
        sections.push(lines.join("\n").trim());
        return;
      }
      case "BarChart": {
        const parsed = BarChartPropsSchema.safeParse(p);
        if (!parsed.success) return;
        const bp = parsed.data;
        const lines: string[] = [];
        if (bp.title) lines.push(`## ${md(bp.title)}`);
        if (bp.subtitle) lines.push(`*${md(bp.subtitle)}*`);
        if (drawChart) {
          const count = bp.bars?.length ?? bp.labels?.length ?? 5;
          const height = bp.height ?? (bp.orientation === "vertical" ? 300 : Math.max(220, Math.min(460, count * 40 + 64)));
          const opt = buildBarOption(bp, false, spec.theme, true);
          const svgPath = addSvg("bar", bp.title, drawChart(opt, 760, height));
          lines.push("", `![${md(bp.title || "Bar chart")}](./${svgPath})`);
        }
        if (bp.series?.length && bp.labels?.length) {
          const headers = ["Category", ...bp.series.map((s) => md(s.name))];
          lines.push("", `| ${headers.join(" | ")} |`, `| ${headers.map(() => "---").join(" | ")} |`);
          for (let i = 0; i < bp.labels.length; i++) {
            lines.push(
              `| ${[md(bp.labels[i]), ...bp.series.map((s) => (i < s.values.length ? md(formatCardValue(s.values[i], bp.unit)) : "—"))].join(" | ")} |`,
            );
          }
        } else if (bp.bars?.length) {
          lines.push("", "| Item | Value |", "| --- | --- |");
          for (const b of bp.bars) {
            lines.push(`| ${md(b.label)} | ${md(formatCardValue(b.value, bp.unit))} |`);
          }
        }
        sections.push(lines.join("\n").trim());
        return;
      }
      case "DonutChart": {
        const parsed = DonutChartPropsSchema.safeParse(p);
        if (!parsed.success) return;
        const dp = parsed.data;
        const total = dp.slices.reduce((sum, s) => sum + s.value, 0);
        const lines: string[] = [];
        if (dp.title) lines.push(`## ${md(dp.title)}`);
        if (dp.subtitle) lines.push(`*${md(dp.subtitle)}*`);
        if (drawChart) {
          const opt = buildDonutOption(dp, false, true);
          const svgPath = addSvg("donut", dp.title, drawChart(opt, 420, 320));
          lines.push("", `![${md(dp.title || "Donut chart")}](./${svgPath})`);
        }
        lines.push("", "| Segment | Value | Share |", "| --- | --- | --- |");
        for (const s of dp.slices) {
          const pct = total > 0 ? `${Math.round((s.value / total) * 100)}%` : "0%";
          lines.push(`| ${md(s.label)} | ${md(formatCardValue(s.value, dp.unit))} | ${pct} |`);
        }
        sections.push(lines.join("\n").trim());
        return;
      }
      case "CandlestickChart": {
        const parsed = CandlestickChartPropsSchema.safeParse(p);
        if (!parsed.success) return;
        const cp = parsed.data;
        const lines: string[] = [];
        if (cp.title) lines.push(`## ${md(cp.title)}`);
        if (cp.subtitle) lines.push(`*${md(cp.subtitle)}*`);
        if (drawChart) {
          const opt = buildCandlestickOption(cp, false, true);
          const svgPath = addSvg("candles", cp.title, drawChart(opt, 760, cp.height ?? 340));
          lines.push("", `![${md(cp.title || "Candlestick chart")}](./${svgPath})`);
        }
        const overlays = cp.overlays ?? [];
        const headers = ["Date", "Open", "Close", "Low", "High", ...overlays.map((o) => md(o.name))];
        lines.push("", `| ${headers.join(" | ")} |`, `| ${headers.map(() => "---").join(" | ")} |`);
        for (let i = 0; i < Math.min(cp.dates.length, cp.candles.length); i++) {
          const [o, c, l, h] = cp.candles[i];
          lines.push(
            `| ${[
              md(cp.dates[i]),
              md(formatCardValue(o, cp.unit)),
              md(formatCardValue(c, cp.unit)),
              md(formatCardValue(l, cp.unit)),
              md(formatCardValue(h, cp.unit)),
              ...overlays.map((ov) => (typeof ov.values[i] === "number" ? md(formatCardValue(ov.values[i]!, cp.unit)) : "—")),
            ].join(" | ")} |`,
          );
        }
        sections.push(lines.join("\n").trim());
        return;
      }
      case "ProgressList": {
        const parsed = ProgressListPropsSchema.safeParse(p);
        if (!parsed.success) return;
        const pp = parsed.data;
        const lines: string[] = [];
        if (pp.title) lines.push(`## ${md(pp.title)}`);
        if (pp.subtitle) lines.push(`*${md(pp.subtitle)}*`);
        lines.push("", "| Item | Progress | Completion |", "| --- | --- | --- |");
        for (const it of pp.items) {
          const max = it.max ?? 100;
          const pct = Math.max(0, Math.min(100, Math.round((it.value / max) * 100)));
          const val = it.displayValue ?? `${formatCardValue(it.value)} / ${formatCardValue(max)}`;
          lines.push(`| ${md(it.label)} | ${md(val)} | ${pct}% |`);
        }
        sections.push(lines.join("\n").trim());
        return;
      }
      case "InfoCard": {
        const parsed = InfoCardPropsSchema.safeParse(p);
        if (parsed.success) {
          const cp = parsed.data;
          const lines = [`### ${md(cp.title)}${cp.badge ? ` · ${md(cp.badge)}` : ""}`];
          if (cp.subtitle) lines.push(`*${md(cp.subtitle)}*`);
          if (cp.body) lines.push("", md(cp.body));
          if (cp.meta?.length) {
            lines.push("");
            for (const m of cp.meta) lines.push(`- **${md(m.label)}:** ${md(m.value)}`);
          }
          sections.push(lines.join("\n"));
        }
        for (const cid of children) walk(cid);
        return;
      }
      case "Timeline": {
        const parsed = TimelinePropsSchema.safeParse(p);
        if (!parsed.success) return;
        const tp = parsed.data;
        const lines: string[] = [];
        if (tp.title) lines.push(`## ${md(tp.title)}`);
        if (tp.subtitle) lines.push(`*${md(tp.subtitle)}*`);
        if (lines.length) lines.push("");
        for (const ev of tp.events) {
          const tag = ev.tag ? ` · ${md(ev.tag)}` : "";
          const status = ev.status ? ` *(${md(ev.status)})*` : "";
          const detail = ev.detail ? ` — ${md(ev.detail)}` : "";
          lines.push(`- **${md(ev.time)}** · **${md(ev.title)}**${tag}${status}${detail}`);
        }
        sections.push(lines.join("\n").trim());
        return;
      }
      case "FlowGraph": {
        const parsed = FlowGraphPropsSchema.safeParse(p);
        if (!parsed.success) return;
        const gp = parsed.data;
        const lines: string[] = [];
        if (gp.title) lines.push(`## ${md(gp.title)}`);
        if (gp.subtitle) lines.push(`*${md(gp.subtitle)}*`);
        if (drawChart) {
          const svgPath = addSvg("graph", gp.title, renderFlowGraphToSvg(gp, spec.theme));
          lines.push("", `![${md(gp.title || "Flow graph")}](./${svgPath})`);
        }
        const idMap = new Map<string, string>();
        lines.push("", "```mermaid", gp.direction === "LR" ? "flowchart LR" : "flowchart TD");
        gp.nodes.forEach((n, i) => {
          const mid = mermaidId(n.id, i);
          idMap.set(n.id, mid);
          lines.push(`  ${mid}["${mermaidLabel(n.detail ? `${n.label} — ${n.detail}` : n.label)}"]`);
        });
        for (const e of gp.edges) {
          const from = idMap.get(e.from);
          const to = idMap.get(e.to);
          if (!from || !to) continue;
          lines.push(e.label ? `  ${from} -->|"${mermaidLabel(e.label)}"| ${to}` : `  ${from} --> ${to}`);
        }
        lines.push("```");
        sections.push(lines.join("\n").trim());
        return;
      }
      case "DataTable": {
        const parsed = DataTablePropsSchema.safeParse(p);
        if (!parsed.success) return;
        const tp = parsed.data;
        const lines: string[] = [];
        if (tp.title) lines.push(`## ${md(tp.title)}`);
        if (tp.subtitle) lines.push(`*${md(tp.subtitle)}*`);
        lines.push("", `| ${tp.columns.map(md).join(" | ")} |`, `| ${tp.columns.map(() => "---").join(" | ")} |`);
        for (const r of tp.rows) {
          lines.push(`| ${tp.columns.map((_, ci) => md(r[ci] ?? "")).join(" | ")} |`);
        }
        sections.push(lines.join("\n").trim());
        return;
      }
      case "Callout": {
        const parsed = CalloutPropsSchema.safeParse(p);
        if (!parsed.success) return;
        const cp = parsed.data;
        sections.push(cp.title ? `> **${md(cp.title)}:** ${md(cp.body)}` : `> ${md(cp.body)}`);
        return;
      }
      case "ChangeSummary": {
        const parsed = RESPONSE_CARD_SCHEMAS.ChangeSummary.safeParse(p);
        if (!parsed.success) return;
        const cp = parsed.data;
        const lines = [`## ${md(cp.title)}`];
        if (cp.subtitle) lines.push(`*${md(cp.subtitle)}*`);
        if (cp.metrics?.length) {
          lines.push("");
          for (const m of cp.metrics) {
            const val = `${md(m.value)}${m.unit ? ` ${md(m.unit)}` : ""}`;
            lines.push(`- **${md(m.label)}:** ${val}${m.delta ? ` (${md(m.delta)})` : ""}`);
          }
        }
        if (cp.goal) {
          const pct = Math.round(Math.min(100, Math.max(0, (cp.goal.current / cp.goal.target) * 100)));
          const cur = cp.goal.currentLabel ?? String(cp.goal.current);
          const tgt = cp.goal.targetLabel ?? String(cp.goal.target);
          lines.push(`- **${md(cp.goal.label)}:** ${md(cur)} / ${md(tgt)} (${pct}%)`);
        }
        if (cp.rows?.length) {
          lines.push("", "| Metric | Before | Now | Delta |", "| --- | --- | --- | --- |");
          for (const r of cp.rows) {
            lines.push(`| ${md(r.label)} | ${md(r.prev ?? "—")} | ${md(r.curr)} | ${md(r.delta ?? "—")} |`);
          }
        }
        sections.push(lines.join("\n").trim());
        return;
      }
      case "RecommendationCard": {
        const parsed = RESPONSE_CARD_SCHEMAS.RecommendationCard.safeParse(p);
        if (!parsed.success) return;
        const rp = parsed.data;
        const rec = rp.options.find((o) => o.id === rp.recommendedId) ?? rp.options[0];
        const lines = [
          `## ${md(rp.title)}`,
          `**Recommended:** ${md(rec.label)}${rec.cost ? ` (${md(rec.cost)})` : ""}${rec.confidence !== undefined ? ` · ${Math.round(rec.confidence)}% fit` : ""}`,
          md(rec.summary),
        ];
        if (rec.pros?.length) for (const pro of rec.pros) lines.push(`- ${md(pro)}`);
        if (rec.tradeoff) lines.push(`- *Tradeoff:* ${md(rec.tradeoff)}`);
        const others = rp.options.filter((o) => o.id !== rec.id);
        if (others.length) {
          lines.push(`- *Alternatives:* ${others.map((o) => `${md(o.label)}${o.cost ? ` (${md(o.cost)})` : ""}`).join(", ")}`);
        }
        sections.push(lines.join("\n").trim());
        return;
      }
      case "DecisionCard": {
        const parsed = RESPONSE_CARD_SCHEMAS.DecisionCard.safeParse(p);
        if (!parsed.success) return;
        const dp = parsed.data;
        const lines = [`## ${md(dp.title)}`];
        if (dp.subtitle) lines.push(`*${md(dp.subtitle)}*`);
        if (dp.committedSummary) {
          lines.push(`- **Submitted:** ${md(dp.committedSummary)}`);
        } else {
          for (const f of dp.fields) {
            const opts = f.options?.map((o) => (typeof o === "string" ? md(o) : md(o.label))).join(" / ");
            lines.push(`- **${md(f.label)}**${opts ? `: ${opts}` : ""}`);
          }
        }
        sections.push(lines.join("\n").trim());
        return;
      }
      case "DraftCard": {
        const parsed = RESPONSE_CARD_SCHEMAS.DraftCard.safeParse(p);
        if (!parsed.success) return;
        const dp = parsed.data;
        const lines = [`## ${md(dp.title ?? "Draft")}`];
        if (dp.to?.length) lines.push(`- **To:** ${dp.to.map(md).join(", ")}`);
        if (dp.subject) lines.push(`- **Subject:** ${md(dp.subject)}`);
        if (dp.attachments?.length) lines.push(`- **Attachments:** ${dp.attachments.map(md).join(", ")}`);
        lines.push("", md(dp.body));
        sections.push(lines.join("\n").trim());
        return;
      }
      case "ProgressTracker": {
        const parsed = RESPONSE_CARD_SCHEMAS.ProgressTracker.safeParse(p);
        if (!parsed.success) return;
        const pp = parsed.data;
        const done = pp.items.filter((i) => i.done).length;
        const pct = Math.round((done / pp.items.length) * 100);
        const lines = [`## ${md(pp.title)} (${done}/${pp.items.length} · ${pct}%)`];
        for (const item of pp.items) {
          lines.push(`- [${item.done ? "x" : " "}] ${md(item.title)}${item.meta ? ` *(${md(item.meta)})*` : ""}`);
        }
        sections.push(lines.join("\n").trim());
        return;
      }
      case "CitedAnswer": {
        const parsed = RESPONSE_CARD_SCHEMAS.CitedAnswer.safeParse(p);
        if (!parsed.success) return;
        const cp = parsed.data;
        const lines: string[] = [];
        if (cp.title) lines.push(`## ${md(cp.title)}`);
        lines.push(
          cp.segments
            .map((seg) => `${md(seg.text)}${seg.sourceIds?.length ? ` ${seg.sourceIds.map((id) => `[${id}]`).join("")}` : ""}`)
            .join(" "),
        );
        lines.push("");
        for (const src of cp.sources) {
          lines.push(`${src.id}. **${md(src.title)}**${src.meta ? ` (${md(src.meta)})` : ""} — “${md(src.quote)}”`);
        }
        sections.push(lines.join("\n").trim());
        return;
      }
      case "ReviewThread": {
        const parsed = RESPONSE_CARD_SCHEMAS.ReviewThread.safeParse(p);
        if (!parsed.success) return;
        const rp = parsed.data;
        const lines = [`## ${md(rp.anchor)} (${md(rp.status ?? "open")})`, `> ${md(rp.excerpt)}`, ""];
        for (const c of rp.comments) {
          lines.push(`- **${md(c.author)}:** ${md(c.text)}`);
        }
        sections.push(lines.join("\n").trim());
        return;
      }
      case "RadialGauge": {
        const parsed = RESPONSE_CARD_SCHEMAS.RadialGauge.safeParse(p);
        if (!parsed.success) return;
        const gp = parsed.data;
        const lines = [`## ${md(gp.title)}`];
        if (drawChart) {
          const svgPath = addSvg("gauge", gp.title, radialGaugeToSvg(gp));
          lines.push("", `![${md(gp.title)}](./${svgPath})`);
        }
        const display = gp.displayValue ?? `${Math.round(gp.value * 10) / 10}%`;
        lines.push("", `- **${md(display)}**${gp.summaryBadge ? ` (${md(gp.summaryBadge)})` : ""}${gp.valueLabel ? ` — ${md(gp.valueLabel)}` : ""}`);
        sections.push(lines.join("\n").trim());
        return;
      }
      case "ComparisonBars": {
        const parsed = RESPONSE_CARD_SCHEMAS.ComparisonBars.safeParse(p);
        if (!parsed.success) return;
        const bp = parsed.data;
        const lines = [`## ${md(bp.title)}`];
        if (drawChart) {
          const svgPath = addSvg("bars", bp.title, comparisonBarsToSvg(bp));
          lines.push("", `![${md(bp.title)}](./${svgPath})`);
        }
        if (bp.headlineValue) {
          lines.push(`- **Total:** ${md(bp.headlineValue)}${bp.headlineUnit ? ` ${md(bp.headlineUnit)}` : ""}${bp.delta ? ` (${md(bp.delta)})` : ""}`);
        }
        lines.push("", "| Category | Value |", "| --- | --- |");
        for (const item of bp.items) {
          lines.push(`| ${md(item.label)} | ${md(item.displayValue ?? String(item.value))} |`);
        }
        sections.push(lines.join("\n").trim());
        return;
      }
    }
  };

  walk(ui.root);

  const markdown = `${sections.filter(Boolean).join("\n\n")}\n`;
  return { markdown, svgs };
}

/** Builds `report.md`, standalone vector `.svg` files for every chart/graph, and a `.zip` bundle. */
export async function buildVisualExportBundle(spec: VisualSpec): Promise<VisualExportBundle> {
  const { renderEChartToSvg } = await import("./echarts.ts");
  const { markdown, svgs } = buildVisualContent(spec, renderEChartToSvg);
  const zipBytes = buildZip([
    { path: "report.md", content: markdown },
    ...svgs.map((f) => ({ path: f.path, content: f.svg })),
  ]);
  return { markdown, svgs, zipBytes };
}

/** Generates a clean text-only Markdown report (stored on `artifact.markdown`). */
export function visualToMarkdown(spec: VisualSpec): string {
  return buildVisualContent(spec).markdown;
}
