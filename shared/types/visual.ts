// Declarative visual communication schema shared between the server plugin and frontend renderers.
// Powered by Vercel's `@json-render/core` element-tree spec (`ui`) plus Apache ECharts SVG charts.
// Models emit only validated JSON specs — zero raw HTML, CSS, or script execution.

export const VISUAL_HUES = ["blue", "emerald", "amber", "rose", "violet", "teal", "slate"] as const;
export type VisualHue = (typeof VISUAL_HUES)[number];

export const VISUAL_TONES = ["neutral", "accent", "ok", "warn", "bad"] as const;
export type VisualTone = (typeof VISUAL_TONES)[number];

/** Compatible with `@json-render/core` UIElement. */
export interface VisualRenderElement {
  type: string;
  props: Record<string, unknown>;
  children?: string[];
  slots?: Record<string, string[]>;
}

/** Compatible with `@json-render/core` Spec. */
export interface VisualRenderSpec {
  root: string;
  elements: Record<string, VisualRenderElement>;
  state?: Record<string, unknown>;
}

export interface GraphNode {
  id: string;
  label: string;
  detail?: string;
  hue?: VisualHue;
  tone?: VisualTone;
}

export interface GraphEdge {
  from: string;
  to: string;
  label?: string;
}

export interface GraphBlock {
  type: "graph";
  title?: string;
  subtitle?: string;
  direction: "TB" | "LR";
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export interface VisualSpec {
  title: string;
  subtitle?: string;
  theme?: VisualHue;
  spokenSummary?: string;
  /** Validated `@json-render/core` element-tree specification. */
  ui: VisualRenderSpec;
}
