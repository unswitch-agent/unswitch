// Strict runtime validator and normalizer for `show_visual` payloads.
// Accepts Vercel `@json-render` specs (flat `{ root, elements }` or nested `{ type, props, children }`),
// coerces forgiving LLM aliases, validates every element against the Zod `visualCatalog`,
// enforces bounded element counts, and strips unknown/unsafe fields.

import { autoFixSpec, nestedToFlat, type Spec } from "@json-render/core";
import { normalizeCardProps, resolveCardName } from "@unswitch/cards/core";
import { isRecord } from "../../shared/record.ts";
import {
  VISUAL_HUES,
  type VisualHue,
  type VisualRenderElement,
  type VisualRenderSpec,
  type VisualSpec,
} from "../../shared/types/visual.ts";
import { visualCatalog, type VisualComponentName } from "./catalog.ts";

const HUE_SET = new Set<string>(VISUAL_HUES);
const MAX_ELEMENTS = 64;
const MAX_TREE_DEPTH = 12;
const MAX_EXPANDED_NODES = 256;
const FORBIDDEN_ELEMENT_IDS = new Set(["__proto__", "constructor", "prototype"]);

function assertBoundedNestedTree(node: unknown, depth = 0, seen = { count: 0 }): void {
  if (depth > MAX_TREE_DEPTH) {
    throw new Error(`Visual UI tree is nested deeper than ${MAX_TREE_DEPTH} levels.`);
  }
  if (Array.isArray(node)) {
    for (const item of node) assertBoundedNestedTree(item, depth, seen);
    return;
  }
  if (++seen.count > MAX_ELEMENTS) {
    throw new Error(`Visual UI tree exceeds the maximum of ${MAX_ELEMENTS} elements.`);
  }
  if (isRecord(node)) {
    if (Array.isArray(node.children)) {
      for (const child of node.children) assertBoundedNestedTree(child, depth + 1, seen);
    }
    if (isRecord(node.slots)) {
      for (const slot of Object.values(node.slots)) assertBoundedNestedTree(slot, depth + 1, seen);
    }
  }
}

function cleanText(v: unknown, max: number): string {
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  if (typeof v !== "string") return "";
  return v.replace(/\s+/g, " ").trim().slice(0, max);
}

function optText(v: unknown, max: number): string | undefined {
  const s = cleanText(v, max);
  return s || undefined;
}

function cleanHue(v: unknown): VisualHue | undefined {
  if (typeof v !== "string") return undefined;
  const k = v.trim().toLowerCase();
  return HUE_SET.has(k) ? (k as VisualHue) : undefined;
}

const COMPONENT_ALIASES: Record<string, VisualComponentName> = {
  stack: "Stack",
  grid: "Grid",
  section: "Section",
  metriccard: "MetricCard",
  metric: "MetricCard",
  kpi: "MetricCard",
  linechart: "LineChart",
  "line-chart": "LineChart",
  areachart: "LineChart",
  barchart: "BarChart",
  "bar-chart": "BarChart",
  donutchart: "DonutChart",
  "donut-chart": "DonutChart",
  piechart: "DonutChart",
  candlestickchart: "CandlestickChart",
  candlestick: "CandlestickChart",
  ohlc: "CandlestickChart",
  progresslist: "ProgressList",
  "progress-list": "ProgressList",
  infocard: "InfoCard",
  card: "InfoCard",
  timeline: "Timeline",
  flowgraph: "FlowGraph",
  graph: "FlowGraph",
  datatable: "DataTable",
  table: "DataTable",
  callout: "Callout",
  alert: "Callout",
};

function resolveComponentName(raw: string): VisualComponentName | null {
  if (Object.hasOwn(visualCatalog.data.components, raw)) return raw as VisualComponentName;
  const key = raw.trim().toLowerCase();
  if (Object.hasOwn(COMPONENT_ALIASES, key)) return COMPONENT_ALIASES[key];
  return resolveCardName(raw);
}

/** Normalizes common LLM prop aliases before Zod validation so first-try calls succeed reliably. */
function normalizeElementProps(type: VisualComponentName, raw: Record<string, unknown>): Record<string, unknown> {
  const cardName = resolveCardName(type);
  if (cardName) {
    const normalized = normalizeCardProps(cardName, raw);
    if (normalized.hue === undefined && normalized.color !== undefined) normalized.hue = normalized.color;
    return normalized;
  }
  const p: Record<string, unknown> = { ...raw };
  if (p.hue === undefined && p.color !== undefined) p.hue = p.color;

  if (type === "MetricCard") {
    if (p.label === undefined && p.title !== undefined) p.label = p.title;
    if (p.delta === undefined && p.change !== undefined) p.delta = p.change;
    if (p.note === undefined && (p.subtitle !== undefined || p.description !== undefined)) p.note = p.subtitle ?? p.description;
  }

  if (type === "InfoCard") {
    if (p.body === undefined && (p.description !== undefined || p.summary !== undefined)) p.body = p.description ?? p.summary;
    if (p.badge === undefined && p.tag !== undefined) p.badge = p.tag;
  }

  if (type === "Callout") {
    if (p.body === undefined && (p.text !== undefined || p.description !== undefined || p.message !== undefined)) {
      p.body = p.text ?? p.description ?? p.message;
    }
  }

  if (type === "LineChart") {
    // Support `points: [{ label/x, value/y }]` shorthand by converting into `labels` + single `series`.
    if (!Array.isArray(p.series) && Array.isArray(p.points)) {
      const pts = p.points.filter(isRecord);
      p.labels = pts.map((pt, i) => String(pt.label ?? pt.x ?? pt.date ?? i + 1));
      p.series = [{ name: String(p.seriesName ?? p.title ?? "Value"), hue: p.hue, values: pts.map((pt) => pt.value ?? pt.y ?? null) }];
    }
    if (Array.isArray(p.series)) {
      p.series = p.series.map((s) => {
        if (!isRecord(s)) return s;
        return {
          ...s,
          name: s.name ?? s.label ?? "Series",
          hue: s.hue ?? s.color,
          values: s.values ?? s.data,
        };
      });
    }
    if (Array.isArray(p.markLines)) {
      p.markLines = p.markLines.map((m) => (isRecord(m) ? { ...m, hue: m.hue ?? m.color } : m));
    }
  }

  if (type === "BarChart") {
    if (p.bars === undefined && p.series === undefined && (Array.isArray(p.items) || Array.isArray(p.data))) {
      p.bars = p.items ?? p.data;
    }
    if (Array.isArray(p.bars)) {
      p.bars = p.bars.map((b) =>
        isRecord(b)
          ? {
              ...b,
              label: b.label ?? b.name ?? b.title,
              value: b.value ?? b.count ?? b.amount,
              hue: b.hue ?? b.color,
            }
          : b,
      );
    }
    if (Array.isArray(p.series)) {
      p.series = p.series.map((s) =>
        isRecord(s) ? { ...s, name: s.name ?? s.label ?? "Series", hue: s.hue ?? s.color, values: s.values ?? s.data } : s,
      );
    }
  }

  if (type === "DonutChart") {
    if (p.slices === undefined && (Array.isArray(p.items) || Array.isArray(p.data))) {
      p.slices = p.items ?? p.data;
    }
    if (Array.isArray(p.slices)) {
      p.slices = p.slices
        .filter((s) => isRecord(s) && Number(s.value ?? s.count ?? s.amount) > 0)
        .map((s) => {
          const r = s as Record<string, unknown>;
          return { ...r, label: r.label ?? r.name ?? r.title, value: r.value ?? r.count ?? r.amount, hue: r.hue ?? r.color };
        });
    }
  }

  if (type === "CandlestickChart") {
    if (p.dates === undefined && Array.isArray(p.labels)) p.dates = p.labels;
    if (Array.isArray(p.overlays)) {
      p.overlays = p.overlays.map((o) =>
        isRecord(o) ? { ...o, name: o.name ?? o.label ?? "MA", hue: o.hue ?? o.color, values: o.values ?? o.data } : o,
      );
    }
  }

  if (type === "ProgressList") {
    if (p.items === undefined && Array.isArray(p.progress)) p.items = p.progress;
    if (Array.isArray(p.items)) {
      p.items = p.items.map((it) =>
        isRecord(it)
          ? {
              ...it,
              label: it.label ?? it.title ?? it.name,
              value: it.value ?? it.current,
              max: it.max ?? it.target ?? it.total,
              hue: it.hue ?? it.color,
              note: it.note ?? it.description,
            }
          : it,
      );
    }
  }

  if (type === "Timeline") {
    if (p.events === undefined && Array.isArray(p.items)) p.events = p.items;
    if (Array.isArray(p.events)) {
      p.events = p.events.map((ev, i) =>
        isRecord(ev)
          ? {
              ...ev,
              time: ev.time ?? ev.date ?? ev.when ?? `#${i + 1}`,
              title: ev.title ?? ev.label ?? ev.name,
              detail: ev.detail ?? ev.description ?? ev.note,
              tag: ev.tag ?? ev.badge,
              hue: ev.hue ?? ev.color,
            }
          : ev,
      );
    }
  }

  if (type === "FlowGraph") {
    const rawNodes = Array.isArray(p.nodes) ? p.nodes : [];
    const seen = new Set<string>();
    const cleanNodes: Record<string, unknown>[] = [];
    for (const n of rawNodes) {
      if (!isRecord(n)) continue;
      const id = cleanText(n.id, 40);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      cleanNodes.push({
        id,
        label: n.label ?? n.title ?? n.name ?? id,
        detail: n.detail ?? n.subtitle ?? n.description,
        hue: n.hue ?? n.color,
        tone: n.tone,
      });
    }
    p.nodes = cleanNodes;
    const rawEdges = Array.isArray(p.edges) ? p.edges : [];
    p.edges = rawEdges
      .filter(isRecord)
      .map((e) => ({ from: cleanText(e.from ?? e.source, 40), to: cleanText(e.to ?? e.target, 40), label: e.label }))
      .filter((e) => e.from && e.to && seen.has(e.from) && seen.has(e.to));
  }

  return p;
}

function validateTreeSpec(rawUi: unknown): VisualRenderSpec {
  // Validate the complete input before any library normalizes IDs or copies object properties.
  let nodes = 0;
  const inspect = (value: unknown, depth: number): void => {
    if (++nodes > 24_000 || depth > 32) throw new Error("Visual data exceeds the supported size.");
    if (!value || typeof value !== "object") return;
    for (const [key, child] of Object.entries(value)) {
      if (FORBIDDEN_ELEMENT_IDS.has(key)) throw new Error("Invalid visual property.");
      inspect(child, depth + 1);
    }
  };
  inspect(rawUi, 0);
  let flat: Spec;
  if (isRecord(rawUi) && typeof rawUi.root === "string" && isRecord(rawUi.elements)) {
    if (Object.keys(rawUi.elements).length > MAX_ELEMENTS || Object.values(rawUi.elements).some(el => !isRecord(el) || typeof el.type !== "string")) throw new Error("Invalid visual element collection.");
    flat = {
      root: rawUi.root,
      elements: rawUi.elements as Spec["elements"],
      ...(isRecord(rawUi.state) ? { state: rawUi.state } : {}),
    };
  } else if (isRecord(rawUi) && typeof rawUi.type === "string") {
    assertBoundedNestedTree(rawUi);
    flat = nestedToFlat(rawUi);
  } else if (Array.isArray(rawUi) && rawUi.length > 0 && isRecord(rawUi[0]) && typeof rawUi[0].type === "string") {
    // Allow an array of nested component nodes wrapped automatically in a root Stack.
    const wrapped = { type: "Stack", props: { gap: "lg" }, children: rawUi };
    assertBoundedNestedTree(wrapped);
    flat = nestedToFlat(wrapped);
  } else {
    throw new Error('Visual needs a valid "ui" tree (either `{ root, elements }` or a nested `{ type, props, children }` object).');
  }

  if (Object.keys(flat.elements ?? {}).length > MAX_ELEMENTS) {
    throw new Error("Invalid visual element collection.");
  }

  // Validate flat element shapes and fold any `slots` child IDs into `children` before autoFixSpec.
  const normalizedFlatElements: Spec["elements"] = {};
  for (const [id, rawEl] of Object.entries(flat.elements ?? {})) {
    if (FORBIDDEN_ELEMENT_IDS.has(id)) throw new Error("Invalid visual property.");
    if (!isRecord(rawEl) || typeof rawEl.type !== "string") {
      throw new Error("Invalid visual element collection.");
    }
    if (rawEl.children !== undefined && !Array.isArray(rawEl.children)) {
      throw new Error(`Visual element "${id}" must have an array of child IDs.`);
    }
    const childIds: string[] = Array.isArray(rawEl.children)
      ? rawEl.children.filter((c): c is string => typeof c === "string" && !FORBIDDEN_ELEMENT_IDS.has(c))
      : [];
    if (rawEl.slots !== undefined) {
      if (!isRecord(rawEl.slots)) throw new Error(`Visual element "${id}" has invalid slots.`);
      for (const slotVal of Object.values(rawEl.slots)) {
        if (typeof slotVal === "string") {
          if (!FORBIDDEN_ELEMENT_IDS.has(slotVal)) childIds.push(slotVal);
        } else if (Array.isArray(slotVal)) {
          for (const item of slotVal) {
            if (typeof item !== "string") throw new Error(`Visual element "${id}" has invalid slot entry.`);
            if (!FORBIDDEN_ELEMENT_IDS.has(item)) childIds.push(item);
          }
        } else {
          throw new Error(`Visual element "${id}" has invalid slot entry.`);
        }
      }
    }
    normalizedFlatElements[id] = {
      type: rawEl.type,
      props: isRecord(rawEl.props) ? rawEl.props : {},
      children: childIds,
    };
  }
  flat = { ...flat, elements: normalizedFlatElements };

  const fixed = autoFixSpec(flat).spec;
  const rawEntries = Object.entries(fixed.elements ?? {})
    .filter(([id]) => !FORBIDDEN_ELEMENT_IDS.has(id))
    .slice(0, MAX_ELEMENTS);
  if (!rawEntries.length) throw new Error("Visual UI tree has no elements.");

  const validIds = new Set(rawEntries.map(([id]) => id));
  const cleanedMap = Object.create(null) as Record<string, VisualRenderElement>;
  const errors: string[] = [];

  for (const [id, rawEl] of rawEntries) {
    if (!isRecord(rawEl)) continue;
    const compName = resolveComponentName(String(rawEl.type ?? ""));
    if (!compName) {
      errors.push(`Unknown component "${String(rawEl.type ?? "")}" at "${id}". Use one of: ${visualCatalog.componentNames.join(", ")}.`);
      continue;
    }
    const def = visualCatalog.data.components[compName];
    const normalized = normalizeElementProps(compName, isRecord(rawEl.props) ? rawEl.props : {});
    const parsed = def.props.safeParse(normalized);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const path = issue?.path?.length ? `.${issue.path.join(".")}` : "";
      errors.push(`${compName} ("${id}") invalid prop${path}: ${issue?.message ?? "validation failed"}.`);
      continue;
    }

    // Additional semantic check for BarChart: needs either non-empty `bars` or `labels` + `series`.
    if (compName === "BarChart") {
      const b = parsed.data as { bars?: unknown[]; labels?: unknown[]; series?: unknown[] };
      if (!b.bars?.length && !(b.labels?.length && b.series?.length)) {
        errors.push(`BarChart ("${id}") needs either non-empty "bars" or "labels" + "series".`);
        continue;
      }
    }

    const children = Array.isArray(rawEl.children)
      ? [...new Set(rawEl.children.filter((c): c is string => typeof c === "string" && !FORBIDDEN_ELEMENT_IDS.has(c) && validIds.has(c) && c !== id))]
      : [];

    cleanedMap[id] = {
      type: compName,
      props: parsed.data as Record<string, unknown>,
      children,
    };
  }

  if (errors.length) {
    // Reject if any element was malformed so the model can fix it cleanly rather than silently dropping it.
    throw new Error(errors.slice(0, 3).join(" "));
  }

  // Prune children referencing elements that failed validation.
  for (const el of Object.values(cleanedMap)) {
    if (el.children) el.children = el.children.filter((cid) => Object.hasOwn(cleanedMap, cid));
  }

  const root =
    typeof fixed.root === "string" && !FORBIDDEN_ELEMENT_IDS.has(fixed.root) && Object.hasOwn(cleanedMap, fixed.root)
      ? fixed.root
      : Object.keys(cleanedMap)[0];
  if (!root) throw new Error("Visual UI tree has no valid root element.");

  // Enforce strict acyclicity, bounded depth, and bounded expanded render budget (prevents cycle & diamond-DAG render DoS).
  const activeStack = new Set<string>();
  let expandedCount = 0;
  const verifyTree = (nodeId: string, depth: number): void => {
    if (depth > MAX_TREE_DEPTH) {
      throw new Error(`Visual UI tree is nested deeper than ${MAX_TREE_DEPTH} levels.`);
    }
    if (activeStack.has(nodeId)) {
      throw new Error(`Visual UI tree contains a cycle involving "${nodeId}".`);
    }
    if (++expandedCount > MAX_EXPANDED_NODES) {
      throw new Error("Visual UI tree expands to too many rendered nodes (remove duplicate shared subtrees).");
    }
    activeStack.add(nodeId);
    const el = cleanedMap[nodeId];
    for (const childId of el?.children ?? []) {
      verifyTree(childId, depth + 1);
    }
    activeStack.delete(nodeId);
  };
  verifyTree(root, 0);

  // Copy into a plain record whose keys are guaranteed safe for @json-render/core validation and JSON serialization.
  const cleanedElements: Record<string, VisualRenderElement> = {};
  for (const [k, v] of Object.entries(cleanedMap)) {
    cleanedElements[k] = v;
  }

  // Final structural validation via @json-render/core catalog.
  const specResult = visualCatalog.validate({ root, elements: cleanedElements });
  if (!specResult.success) {
    const first = specResult.error?.issues[0];
    throw new Error(`Visual spec validation failed: ${first?.message ?? "invalid structure"}.`);
  }

  return { root, elements: cleanedElements };
}

/** Validates any VisualSpec into a canonical `@json-render` Spec. */
export function resolveRenderSpec(spec: VisualSpec): VisualRenderSpec | null {
  try {
    if (spec.ui && spec.ui.root && spec.ui.elements?.[spec.ui.root]) {
      return validateTreeSpec(spec.ui);
    }
  } catch {
    return null;
  }
  return null;
}

/** Validates, sanitizes, and normalizes any `show_visual` tool payload into a canonical VisualSpec. */
export function validateVisualSpec(input: unknown): VisualSpec {
  if (!isRecord(input)) throw new Error("Visual payload must be an object with title and ui.");
  const title = cleanText(input.title, 120);
  if (!title) throw new Error('Visual needs a non-empty "title".');

  const rawUi = input.ui ?? input.spec ?? input.tree;
  if (rawUi === undefined) {
    throw new Error('Visual needs a "ui" component tree (using Stack, Grid, LineChart, BarChart, DonutChart, CandlestickChart, MetricCard, etc.).');
  }
  const ui = validateTreeSpec(rawUi);

  return {
    title,
    subtitle: optText(input.subtitle, 200),
    theme: cleanHue(input.theme ?? input.color),
    spokenSummary: optText(input.spokenSummary, 400),
    ui,
  };
}
