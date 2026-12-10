// Zero-dependency shared presentation theme & 16:9 slide scene compiler.
// Runs identically in the offline OS-confined document-worker (Node ESM) and the Vite React UI.

export const SLIDE_WIDTH = 13.333;
export const SLIDE_HEIGHT = 7.5;

export const MAX_SLIDES = 200;
export const MAX_BULLETS_PER_SLIDE = 50;
export const MAX_COLUMNS = 6;
export const MAX_METRICS = 8;
export const MAX_STEPS = 8;
export const MAX_TABLE_COLS = 12;
export const MAX_TABLE_ROWS = 30;
export const MAX_CHART_CATEGORIES = 24;
export const MAX_CHART_SERIES = 6;
export const MAX_NOTES_CHARS = 8000;

export const SLIDE_LAYOUTS = [
  "title",
  "section",
  "content",
  "two-column",
  "metrics",
  "cards",
  "table",
  "chart",
  "timeline",
  "quote",
  "closing",
];

export const CHART_TYPES = ["bar", "horizontal-bar", "line", "stacked-bar"];

export const SAFE_OFFICE_FONTS = [
  "Calibri",
  "Arial",
  "Georgia",
  "Cambria",
  "Times New Roman",
  "Verdana",
  "Trebuchet MS",
  "Helvetica",
  "Courier New",
  "Inter",
];

const SAFE_FONT_LOOKUP = new Map(SAFE_OFFICE_FONTS.map((f) => [f.toLowerCase(), f]));
const HEX_COLOR_RE = /^#?([0-9a-fA-F]{6})$/;

// ---------- Color & contrast utilities ----------

export function normalizeHex(raw, fieldName) {
  if (typeof raw !== "string") throw new Error(`Invalid hex color for ${fieldName}.`);
  const match = HEX_COLOR_RE.exec(raw.trim());
  if (!match) throw new Error(`Color ${fieldName} must be a 6-character hex value like #1E2761.`);
  return match[1].toUpperCase();
}

function hexToRgb(hex) {
  const n = parseInt(hex, 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

function rgbToHex(r, g, b) {
  const clamp = (v) => Math.max(0, Math.min(255, Math.round(v)));
  return [clamp(r), clamp(g), clamp(b)].map((v) => v.toString(16).padStart(2, "0")).join("").toUpperCase();
}

export function mixHex(hexA, hexB, weightB) {
  const a = hexToRgb(hexA);
  const b = hexToRgb(hexB);
  const w = Math.max(0, Math.min(1, weightB));
  return rgbToHex(a.r * (1 - w) + b.r * w, a.g * (1 - w) + b.g * w, a.b * (1 - w) + b.b * w);
}

function relativeLuminance(hex) {
  const { r, g, b } = hexToRgb(hex);
  const lin = [r, g, b].map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

function contrastRatio(hexA, hexB) {
  const l1 = relativeLuminance(hexA);
  const l2 = relativeLuminance(hexB);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

function isDarkHex(hex) {
  return relativeLuminance(hex) < 0.32;
}

export function pickContrastText(bgHex, darkCandidate = "182230", lightCandidate = "FFFFFF") {
  return contrastRatio(darkCandidate, bgHex) >= contrastRatio(lightCandidate, bgHex) ? darkCandidate : lightCandidate;
}

export function ensureContrast(fgHex, bgHex, minRatio = 3.2) {
  if (contrastRatio(fgHex, bgHex) >= minRatio) return fgHex;
  const target = isDarkHex(bgHex) ? "FFFFFF" : "111827";
  for (let step = 1; step <= 10; step++) {
    const candidate = mixHex(fgHex, target, step * 0.1);
    if (contrastRatio(candidate, bgHex) >= minRatio) return candidate;
  }
  return target;
}

function safeFont(raw, fallback) {
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  return SAFE_FONT_LOOKUP.get(raw.trim().toLowerCase()) ?? fallback;
}

// ---------- Curated theme presets ----------

function buildTheme({
  id,
  name,
  defaultDark = false,
  primary,
  accent,
  secondary,
  highlight,
  background,
  surface,
  darkBg,
  headingFont,
  bodyFont,
}) {
  const p = primary.toUpperCase();
  const a = accent.toUpperCase();
  const s = secondary.toUpperCase();
  const h = (highlight ?? secondary).toUpperCase();
  const bg = background.toUpperCase();
  const surf = surface.toUpperCase();
  const dBg = (darkBg ?? p).toUpperCase();
  const text = isDarkHex(bg) ? "F8FAFC" : mixHex(dBg, "111827", 0.55);
  const muted = isDarkHex(bg) ? mixHex(bg, "FFFFFF", 0.62) : mixHex(text, bg, 0.42);
  const border = isDarkHex(bg) ? mixHex(bg, "FFFFFF", 0.16) : mixHex(bg, dBg, 0.14);
  const subtleSurface = isDarkHex(bg) ? mixHex(bg, "FFFFFF", 0.08) : mixHex(bg, p, 0.05);
  const darkSurface = mixHex(dBg, "FFFFFF", 0.09);
  const darkBorder = mixHex(dBg, "FFFFFF", 0.2);
  const darkText = "F8FAFC";
  const darkMuted = mixHex(dBg, "FFFFFF", 0.68);
  const chartPalette = [a, p, s, h, mixHex(a, s, 0.5), mixHex(p, h, 0.4)];

  return {
    id,
    name,
    defaultDark,
    primary: p,
    accent: a,
    secondary: s,
    highlight: h,
    background: bg,
    surface: surf,
    subtleSurface,
    border,
    text,
    muted,
    darkBg: dBg,
    darkSurface,
    darkBorder,
    darkText,
    darkMuted,
    onPrimary: pickContrastText(p, "111827", "FFFFFF"),
    onAccent: pickContrastText(a, "111827", "FFFFFF"),
    headingFont,
    bodyFont,
    chartPalette,
  };
}

export const PRESENTATION_THEMES = {
  "ocean-depths": buildTheme({
    id: "ocean-depths",
    name: "Ocean Depths",
    primary: "1A2332",
    accent: "2D8B8B",
    secondary: "4A7C9B",
    highlight: "A8DADC",
    background: "F6F9FB",
    surface: "FFFFFF",
    darkBg: "152232",
    headingFont: "Calibri",
    bodyFont: "Calibri",
  }),
  "midnight-executive": buildTheme({
    id: "midnight-executive",
    name: "Midnight Executive",
    primary: "1E2761",
    accent: "3B6EF5",
    secondary: "6384C9",
    highlight: "CADCFC",
    background: "F7F9FD",
    surface: "FFFFFF",
    darkBg: "17204E",
    headingFont: "Georgia",
    bodyFont: "Calibri",
  }),
  "sunset-boulevard": buildTheme({
    id: "sunset-boulevard",
    name: "Sunset Boulevard",
    primary: "264653",
    accent: "E76F51",
    secondary: "F4A261",
    highlight: "E9C46A",
    background: "FBF8F4",
    surface: "FFFFFF",
    darkBg: "213C47",
    headingFont: "Georgia",
    bodyFont: "Arial",
  }),
  "forest-canopy": buildTheme({
    id: "forest-canopy",
    name: "Forest Canopy",
    primary: "2D4A2B",
    accent: "4F7942",
    secondary: "7D8471",
    highlight: "A4AC86",
    background: "FAF9F6",
    surface: "FFFFFF",
    darkBg: "223921",
    headingFont: "Cambria",
    bodyFont: "Calibri",
  }),
  "modern-minimalist": buildTheme({
    id: "modern-minimalist",
    name: "Modern Minimalist",
    primary: "222D38",
    accent: "2563EB",
    secondary: "64748B",
    highlight: "93C5FD",
    background: "FFFFFF",
    surface: "F8FAFC",
    darkBg: "1B242E",
    headingFont: "Arial",
    bodyFont: "Arial",
  }),
  "golden-hour": buildTheme({
    id: "golden-hour",
    name: "Golden Hour",
    primary: "4A403A",
    accent: "C88A04",
    secondary: "C1666B",
    highlight: "F4A900",
    background: "FBF8F3",
    surface: "FFFFFF",
    darkBg: "3C312B",
    headingFont: "Calibri",
    bodyFont: "Calibri",
  }),
  "arctic-frost": buildTheme({
    id: "arctic-frost",
    name: "Arctic Frost",
    primary: "1B314D",
    accent: "4A6FA5",
    secondary: "6B93C4",
    highlight: "D4E4F7",
    background: "F8FAFC",
    surface: "FFFFFF",
    darkBg: "182B44",
    headingFont: "Calibri",
    bodyFont: "Calibri",
  }),
  "desert-rose": buildTheme({
    id: "desert-rose",
    name: "Desert Rose",
    primary: "5D2E46",
    accent: "B87D6D",
    secondary: "C78F8F",
    highlight: "E8D5C4",
    background: "FBF7F4",
    surface: "FFFFFF",
    darkBg: "4A2237",
    headingFont: "Georgia",
    bodyFont: "Calibri",
  }),
  "tech-innovation": buildTheme({
    id: "tech-innovation",
    name: "Tech Innovation",
    defaultDark: true,
    primary: "2563EB",
    accent: "00B4D8",
    secondary: "60A5FA",
    highlight: "38BDF8",
    background: "131924",
    surface: "1C2536",
    darkBg: "0F141E",
    headingFont: "Arial",
    bodyFont: "Arial",
  }),
  "botanical-garden": buildTheme({
    id: "botanical-garden",
    name: "Botanical Garden",
    primary: "2F5239",
    accent: "D98A0E",
    secondary: "B7472A",
    highlight: "F9A620",
    background: "F6F4ED",
    surface: "FFFFFF",
    darkBg: "26422E",
    headingFont: "Cambria",
    bodyFont: "Calibri",
  }),
  "midnight-galaxy": buildTheme({
    id: "midnight-galaxy",
    name: "Midnight Galaxy",
    defaultDark: true,
    primary: "4A4E8F",
    accent: "9B7EDE",
    secondary: "6D72C3",
    highlight: "C4B5FD",
    background: "1A1329",
    surface: "261E3C",
    darkBg: "150F22",
    headingFont: "Arial",
    bodyFont: "Arial",
  }),
  "warm-terracotta": buildTheme({
    id: "warm-terracotta",
    name: "Warm Terracotta",
    primary: "4A2A24",
    accent: "B85042",
    secondary: "7D9B84",
    highlight: "E7B89C",
    background: "F8F5EE",
    surface: "FFFFFF",
    darkBg: "3E221D",
    headingFont: "Georgia",
    bodyFont: "Calibri",
  }),
};

export const PRESENTATION_THEME_IDS = Object.keys(PRESENTATION_THEMES);

export function resolvePresentationTheme(themeId, customTheme) {
  const slug = typeof themeId === "string"
    ? themeId.trim().toLowerCase().replace(/[\s_]+/g, "-")
    : "";
  const base = PRESENTATION_THEMES[slug] ?? PRESENTATION_THEMES["ocean-depths"];
  if (!customTheme || typeof customTheme !== "object" || Array.isArray(customTheme)) {
    return base;
  }

  const primary = customTheme.primary ? normalizeHex(customTheme.primary, "customTheme.primary") : base.primary;
  const accent = customTheme.accent ? normalizeHex(customTheme.accent, "customTheme.accent") : base.accent;
  const secondary = customTheme.secondary ? normalizeHex(customTheme.secondary, "customTheme.secondary") : base.secondary;
  const background = customTheme.background ? normalizeHex(customTheme.background, "customTheme.background") : base.background;
  const surface = customTheme.surface ? normalizeHex(customTheme.surface, "customTheme.surface") : (isDarkHex(background) ? mixHex(background, "FFFFFF", 0.08) : "FFFFFF");
  const defaultDark = typeof customTheme.dark === "boolean" ? customTheme.dark : isDarkHex(background);
  const darkBg = isDarkHex(primary) ? primary : (defaultDark ? background : mixHex(primary, "0F172A", 0.55));
  const text = customTheme.text
    ? ensureContrast(normalizeHex(customTheme.text, "customTheme.text"), background, 4.5)
    : pickContrastText(background, mixHex(darkBg, "111827", 0.55), "F8FAFC");
  const muted = isDarkHex(background) ? mixHex(background, text, 0.65) : mixHex(text, background, 0.42);
  const border = isDarkHex(background) ? mixHex(background, "FFFFFF", 0.16) : mixHex(background, darkBg, 0.14);
  const subtleSurface = isDarkHex(background) ? mixHex(background, "FFFFFF", 0.06) : mixHex(background, primary, 0.05);
  const headingFont = safeFont(customTheme.headingFont, base.headingFont);
  const bodyFont = safeFont(customTheme.bodyFont, base.bodyFont);
  const name = typeof customTheme.name === "string" && customTheme.name.trim() ? customTheme.name.trim() : base.name;

  return {
    id: slug && PRESENTATION_THEMES[slug] ? slug : "custom",
    name,
    defaultDark,
    primary,
    accent,
    secondary,
    highlight: isDarkHex(darkBg) ? mixHex(accent, "FFFFFF", 0.45) : secondary,
    background,
    surface,
    subtleSurface,
    border,
    text,
    muted,
    darkBg,
    darkSurface: mixHex(darkBg, "FFFFFF", 0.09),
    darkBorder: mixHex(darkBg, "FFFFFF", 0.2),
    darkText: "F8FAFC",
    darkMuted: mixHex(darkBg, "FFFFFF", 0.68),
    onPrimary: pickContrastText(primary, "111827", "FFFFFF"),
    onAccent: pickContrastText(accent, "111827", "FFFFFF"),
    headingFont,
    bodyFont,
    chartPalette: [accent, primary, secondary, mixHex(accent, secondary, 0.45), mixHex(primary, accent, 0.5), mixHex(secondary, "FFFFFF", 0.25)],
  };
}

// ---------- Validation ----------

