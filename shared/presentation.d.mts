import type {
  Artifact,
  PresentationMeta,
  Slide,
  SlideChartType,
  SlideLayout,
} from "./types.ts";

export const SLIDE_WIDTH: number;
export const SLIDE_HEIGHT: number;

export const SLIDE_LAYOUTS: readonly SlideLayout[];
export const CHART_TYPES: readonly SlideChartType[];

export interface ResolvedPresentationTheme {
  id: string;
  name: string;
  defaultDark: boolean;
  primary: string;
  accent: string;
  secondary: string;
  highlight: string;
  background: string;
  surface: string;
  subtleSurface: string;
  border: string;
  text: string;
  muted: string;
  darkBg: string;
  darkSurface: string;
  darkBorder: string;
  darkText: string;
  darkMuted: string;
  onPrimary: string;
  onAccent: string;
  headingFont: string;
  bodyFont: string;
  chartPalette: readonly string[];
}

export const PRESENTATION_THEME_IDS: readonly string[];

export interface SlideTextRun {
  text: string;
  bold?: boolean;
  italic?: boolean;
  color?: string;
  bullet?: boolean;
  breakLine?: boolean;
}

export interface SlideShapeElement {
  type: "shape";
  shape: "rect" | "roundRect" | "ellipse" | "line";
  x: number;
  y: number;
  w: number;
  h: number;
  fill?: string;
  fillOpacity?: number;
  line?: string;
  lineWidth?: number;
  rectRadius?: number;
  flipV?: boolean;
  flipH?: boolean;
}

export interface SlideTextElement {
  type: "text";
  x: number;
  y: number;
  w: number;
  h: number;
  runs: SlideTextRun[];
  fontFace: string;
  fontSize: number;
  bold?: boolean;
  italic?: boolean;
  color: string;
  align?: "left" | "center" | "right";
  valign?: "top" | "middle" | "bottom";
  lineSpacing?: number;
  paraSpaceAfter?: number;
  margin?: number;
  uppercase?: boolean;
}

export interface SlideTableElement {
  type: "table";
  x: number;
  y: number;
  w: number;
  h: number;
  colW: number[];
  headerBg: string;
  headerColor: string;
  rowBg: string;
  altRowBg: string;
  borderColor: string;
  textColor: string;
  mutedColor: string;
  fontFace: string;
  fontSize: number;
  headers: string[];
  rows: string[][];
}

export type SlideElement = SlideShapeElement | SlideTextElement | SlideTableElement;

export interface SlideScene {
  index: number;
  layout: SlideLayout;
  tone: "light" | "dark";
  background: string;
  title: string;
  notes?: string;
  elements: SlideElement[];
}

export interface CompiledPresentation {
  title: string;
  theme: ResolvedPresentationTheme;
  slides: SlideScene[];
}

export interface PresentationSourceInput {
  title?: string;
  slides?: Slide[];
  presentation?: PresentationMeta;
}

export function compilePresentation(source: PresentationSourceInput): CompiledPresentation;

export function presentationToMarkdown(
  artifact: Pick<Artifact, "title" | "slides" | "presentation">,
): string;

export function isNumericCell(value: string): boolean;
