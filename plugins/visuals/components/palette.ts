// Semantic color tokens and formatting helpers for VisualSpec blocks.
// Uses CSS color-mix() against the app's --surface and --ink tokens so every chart, card,
// and badge maintains crisp WCAG AA contrast in both Light and Dark themes.

import type { VisualHue, VisualTone } from "../../../shared/types/visual.ts";

export interface VisualSwatch {
  /** Solid accent color for chart bars, lines, donut arcs, and status dots. */
  solid: string;
  /** Soft tinted surface fill for cards, badges, and pills. */
  soft: string;
  /** Subtle tinted border. */
  border: string;
  /** High-contrast foreground ink matching this hue/tone. */
  text: string;
}

export const LIGHT_HUES: Record<VisualHue, string> = {
  blue: "#2563eb",
  emerald: "#0d9468",
  amber: "#d97706",
  rose: "#e11d48",
  violet: "#7c3aed",
  teal: "#0d9488",
  slate: "#64748b",
};

const HUE_BASE = LIGHT_HUES;

export const SERIES_ORDER: readonly VisualHue[] = ["blue", "emerald", "violet", "amber", "rose", "teal", "slate"];

export function hueAt(index: number, explicit?: VisualHue): VisualHue {
  return explicit ?? SERIES_ORDER[index % SERIES_ORDER.length];
}

export function hueSwatch(hue: VisualHue): VisualSwatch {
  const base = HUE_BASE[hue] ?? HUE_BASE.blue;
  return {
    solid: `color-mix(in oklab, ${base} 84%, var(--ink))`,
    soft: `color-mix(in oklab, ${base} 13%, var(--surface))`,
    border: `color-mix(in oklab, ${base} 30%, var(--line))`,
    text: `color-mix(in oklab, ${base} 74%, var(--ink))`,
  };
}

export function toneSwatch(tone: VisualTone): VisualSwatch {
  switch (tone) {
    case "ok":
      return {
        solid: "var(--ok)",
        soft: "var(--ok-soft)",
        border: "color-mix(in oklab, var(--ok) 32%, var(--line))",
        text: "var(--ok)",
      };
    case "warn":
      return {
        solid: "var(--warn)",
        soft: "var(--warn-soft)",
        border: "color-mix(in oklab, var(--warn) 34%, var(--line))",
        text: "var(--warn)",
      };
    case "bad":
      return {
        solid: "var(--bad)",
        soft: "var(--bad-soft)",
        border: "color-mix(in oklab, var(--bad) 32%, var(--line))",
        text: "var(--bad)",
      };
    case "accent":
      return {
        solid: "var(--accent)",
        soft: "var(--accent-soft)",
        border: "var(--accent-line)",
        text: "var(--accent)",
      };
    default:
      return {
        solid: "var(--ink-2)",
        soft: "var(--sunken)",
        border: "var(--line)",
        text: "var(--ink-2)",
      };
  }
}

export function resolveSwatch(opts: { hue?: VisualHue; tone?: VisualTone; fallbackHue?: VisualHue }): VisualSwatch {
  if (opts.tone && opts.tone !== "neutral") return toneSwatch(opts.tone);
  if (opts.hue) return hueSwatch(opts.hue);
  if (opts.tone === "neutral") return toneSwatch("neutral");
  return hueSwatch(opts.fallbackHue ?? "blue");
}

/** Formats numeric chart values concisely with optional unit prefix/suffix. */
export function formatVisualValue(value: number, unit?: string): string {
  const abs = Math.abs(value);
  let numStr: string;
  if (abs >= 1_000_000) {
    numStr = `${(value / 1_000_000).toFixed(abs >= 10_000_000 ? 0 : 1).replace(/\.0$/, "")}M`;
  } else if (abs >= 10_000) {
    numStr = `${(value / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  } else if (Number.isInteger(value)) {
    numStr = value.toLocaleString();
  } else {
    numStr = (Math.round(value * 100) / 100).toLocaleString();
  }
  if (!unit) return numStr;
  if (unit === "$" || unit === "€" || unit === "£" || unit === "R$") return `${unit}${numStr}`;
  if (unit === "%") return `${numStr}%`;
  return `${numStr} ${unit}`;
}
