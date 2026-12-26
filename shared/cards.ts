// What a saved result looks like as a tile. Start, Files, projects and chat all read it from here, so a file looks the same everywhere.
// The shapes themselves, and what each size of them shows, are defined in @unswitch/cards/tiles.

import type { ChartPoint, TileContent, TileFileKind, TileTone } from "@unswitch/cards/tiles";
import type { Artifact, ArtifactKind } from "./types/chat.ts";
import type { VisualSpec } from "./types/visual.ts";

/** Writes a number the way a chart label does: 86,400 is 86.4k, with its unit on the side people expect. */
export function formatCardValue(value: number, unit?: string): string {
  const abs = Math.abs(value);
  let text: string;
  if (abs >= 1_000_000) text = `${(value / 1_000_000).toFixed(abs >= 10_000_000 ? 0 : 1).replace(/\.0$/, "")}M`;
  else if (abs >= 10_000) text = `${(value / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  else if (Number.isInteger(value)) text = value.toLocaleString();
  else text = (Math.round(value * 100) / 100).toLocaleString();
  if (!unit) return text;
  if (unit === "$" || unit === "€" || unit === "£" || unit === "R$") return `${unit}${text}`;
  return unit === "%" ? `${text}%` : `${text} ${unit}`;
}

const MAX_TEXT = 600;

/** The first heading and the words after it, without the Markdown signs. Tables, code and pictures are left out. */
export function readableMarkdown(markdown: string): { title?: string; text: string } {
  let title: string | undefined;
  let code = false;
  const lines: string[] = [];
  for (const raw of markdown.slice(0, 8_000).split("\n")) {
    const line = raw.trim();
    if (/^(```|~~~)/.test(line)) { code = !code; continue; }
    if (code || !line || /^([|<]|!\[|-{3,}$|={3,}$|\*{3,}$)/.test(line)) continue;
    const words = line
      .replace(/^(?:#{1,6}|>|[-*+]|\d{1,3}[.)])\s+/, "")
      .replace(/^\[[ xX]\]\s+/, "")
      .replace(/!?\[([^\][]*)\]\([^()\s]*\)/g, "$1")
      .replace(/[*`~]|\b_|_\b/g, "")
      .trim();
    if (!words) continue;
    if (!title && !lines.length && line.startsWith("#")) title = words;
    else lines.push(words);
  }
  const text = lines.join("\n").slice(0, MAX_TEXT);
  return { ...(title ? { title } : {}), text };
}

const text = (value: unknown): string => typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
const list = (value: unknown): Record<string, unknown>[] => Array.isArray(value) ? value.filter(item => item && typeof item === "object") : [];
const share = (part: number, whole: number) => whole > 0 ? Math.min(1, Math.max(0, part / whole)) : 0;
const number = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : null;

function points(values: unknown, labels: unknown): ChartPoint[] {
  const names = Array.isArray(labels) ? labels.map(text) : [];
  return Array.isArray(values) ? values.map((value, index) => ({ ...(names[index] ? { label: names[index] } : {}), value: number(value) })) : [];
}

function chartContent(type: string, props: Record<string, unknown>, fallback: string): TileContent | null {
  const label = text(props.title) || fallback;
  const unit = text(props.unit) || undefined;
  if (type === "LineChart") {
    const line = points(list(props.series)[0]?.values, props.labels);
    const last = line.findLast(point => point.value !== null)?.value;
    return typeof last === "number" ? { type: "chart", label, value: formatCardValue(last, unit), ...(unit ? { unit } : {}), points: line } : null;
  }
  if (type === "BarChart") {
    const single = list(props.bars);
    const bars = single.length ? points(single.map(bar => bar.value), single.map(bar => bar.label)) : points(list(props.series)[0]?.values, props.labels);
    return bars.some(point => point.value !== null) ? { type: "chart", label, ...(unit ? { unit } : {}), bars: true, points: bars } : null;
  }
  return null;
}

function rowsContent(type: string, props: Record<string, unknown>): TileContent | null {
  switch (type) {
    case "MetricCard": {
      const [value, label, change] = [text(props.value), text(props.label), text(props.delta)];
      return value && label ? { type: "number", value, label, ...(change ? { change } : {}) } : null;
    }
    case "ProgressList": {
      const items = list(props.items).map((item, index) => {
        const max = number(item.max) ?? 100;
        const value = number(item.value) ?? 0;
        return { id: String(index), title: text(item.label), detail: text(item.displayValue) || `${formatCardValue(value)} / ${formatCardValue(max)}`, progress: share(value, max) };
      });
      return items.length ? { type: "progress", items } : null;
    }
    case "DonutChart": {
      const slices = list(props.slices).map(slice => ({ label: text(slice.label), value: number(slice.value) ?? 0 }));
      const total = slices.reduce((sum, { value }) => sum + value, 0);
      return total > 0 ? { type: "progress", items: slices.map(({ label, value }, index) => ({ id: String(index), title: label, detail: formatCardValue(value, text(props.unit) || undefined), progress: share(value, total) })) } : null;
    }
    case "DataTable":
      return tableContent(Array.isArray(props.rows) ? props.rows.map(row => Array.isArray(row) ? row.map(text) : []) : []);
    default:
      return null;
  }
}

const MAX_ROWS = 200;

/** The first column names a row. The last one goes at its end, and those between say more about it. */
function tableContent(rows: readonly (readonly string[])[]): TileContent | null {
  const items = rows.slice(0, MAX_ROWS).flatMap(([title = "", ...rest], index) => {
    if (!title) return [];
    const last = rest.at(-1) ?? "";
    const atEnd = last !== "" && last.length <= 16;
    const detail = (atEnd ? rest.slice(0, -1) : rest).filter(Boolean).join(" · ");
    return [{ id: String(index), title, ...(detail ? { detail } : {}), ...(atEnd ? { value: last } : {}) }];
  });
  return items.length ? { type: "list", items } : null;
}

/** The first chart, or else the first thing on it that has a shape. */
function visualContent({ title, ui }: VisualSpec): TileContent | null {
  const seen = new Set<string>();
  const inOrder = (id: string): { type: string; props: Record<string, unknown> }[] => {
    const element = ui.elements[id];
    if (!element || seen.has(id)) return [];
    seen.add(id);
    return [element, ...(element.children ?? []).flatMap(inOrder)];
  };
  const elements = inOrder(ui.root);
  for (const read of [chartContent, rowsContent]) {
    for (const { type, props } of elements) {
      const content = read(type, props, title);
      if (content) return content;
    }
  }
  return null;
}

const PLAIN: Record<ArtifactKind, TileFileKind> = { visual: "chart", document: "document", spreadsheet: "sheet", presentation: "slides", audio: "other", file: "other" };
const ENDINGS: readonly (readonly [TileFileKind, RegExp])[] = [
  ["pdf", /^pdf$/], ["picture", /^(png|jpe?g|gif|webp|avif|heic|svg)$/], ["video", /^(mp4|mov|webm|m4v)$/],
  ["sheet", /^(xlsx?|csv|tsv|ods)$/], ["slides", /^(pptx?|odp|key)$/], ["document", /^(docx?|md|txt|rtf|odt)$/],
];

/** What a saved result looks like on a tile, read from its own content. Its name is written on the tile already, so this leaves it out. */
const endingOf = (file: Pick<Artifact, "title">) => /\.([a-z0-9]{1,5})$/i.exec(file.title)?.[1]?.toLowerCase();
/** Which of the drawings stands for this file. */
export const fileKind = (file: Pick<Artifact, "title" | "kind">): TileFileKind => ENDINGS.find(([, pattern]) => pattern.test(endingOf(file) ?? ""))?.[0] ?? PLAIN[file.kind];

export function fileTile(file: Artifact): { content: TileContent; tone: TileTone } {
  const ending = endingOf(file), kind = fileKind(file);
  const plain = { content: { type: "file", kind, title: ending ?? file.kind } as const, tone: "deep" } as const;
  switch (file.kind) {
    case "visual": {
      const content = file.visual && visualContent(file.visual);
      return content ? { content, tone: "paper" } : file.visual
        ? { content: { type: "file", kind: "chart", title: file.visual.title, ...(file.visual.subtitle ? { line: file.visual.subtitle } : {}) }, tone: "paper" } : plain;
    }
    case "document": {
      const { title, text } = readableMarkdown(file.markdown ?? "");
      return title || text ? { content: { type: "note", ...(title && title !== file.title ? { title } : {}), text: text || title || file.title }, tone: "paper" } : plain;
    }
    case "spreadsheet": {
      const content = tableContent(file.rows ?? []);
      return content ? { content, tone: "tint" } : plain;
    }
    case "presentation": {
      const slide = file.slides?.[0];
      return slide ? { content: { type: "file", kind: "slides", title: slide.title, ...(slide.subtitle ? { line: slide.subtitle } : {}) }, tone: "accent" } : plain;
    }
    case "audio": {
      const said = file.audio?.transcript.map(line => line.text).join("\n").slice(0, 2_000);
      return file.audio ? { content: { type: "audio", seconds: file.audio.seconds, ...(said ? { transcript: said } : {}) }, tone: "tint" } : plain;
    }
    default:
      return plain;
  }
}

const BULLET = /^\s{0,3}(?:[-*+]|\d{1,3}[.)])\s+(?:\[([ xX])\]\s+)?(.+)$/;

/** An answer as a tile: rows when it is mostly a list, and otherwise a note with its words as written. */
export function answerTile(markdown: string): TileContent {
  const written = markdown.trim();
  const rows = written.split("\n").filter(line => line.trim());
  const found = rows.flatMap((line, index) => {
    const match = BULLET.exec(line);
    const { text: title } = readableMarkdown(match?.[2] ?? "");
    return match && title ? [{ id: String(index), title: title.slice(0, 300), box: match[1] }] : [];
  });
  if (found.length >= 3 && found.length >= rows.length * 0.7) {
    return found.every(({ box }) => box !== undefined)
      ? { type: "tasks", items: found.map(({ id, title, box }) => ({ id, title, status: box === " " ? "todo" as const : "done" as const })) }
      : { type: "list", items: found.map(({ id, title }) => ({ id, title })) };
  }
  return { type: "note", text: written.slice(0, 8_000) };
}
