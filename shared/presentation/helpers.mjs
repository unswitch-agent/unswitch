import { SLIDE_WIDTH, ensureContrast, mixHex } from "./themes.mjs";

export function cleanBulletText(raw) {
  return String(raw ?? "").replace(/^\s*(?:[•◦▪‣]|[-*]\s+)\s*/, "").trim();
}

export function parseRichRuns(text, baseColor, boldLeadIn = false) {
  const cleaned = String(text ?? "");
  if (!cleaned) return [{ text: "", color: baseColor }];

  const runs = [];
  if (cleaned.includes("**")) {
    const parts = cleaned.split(/\*\*([^*]+)\*\*/g);
    for (let i = 0; i < parts.length; i++) {
      if (!parts[i]) continue;
      runs.push({ text: parts[i], bold: i % 2 === 1, color: baseColor });
    }
    return runs.length ? runs : [{ text: cleaned, color: baseColor }];
  }

  if (boldLeadIn) {
    const colon = cleaned.indexOf(":");
    if (colon >= 2 && colon <= 48 && !/^https?$/i.test(cleaned.slice(0, colon))) {
      const head = cleaned.slice(0, colon + 1);
      const tail = cleaned.slice(colon + 1);
      runs.push({ text: head, bold: true, color: baseColor });
      if (tail) runs.push({ text: tail, bold: false, color: baseColor });
      return runs;
    }
  }
  return [{ text: cleaned, color: baseColor }];
}

export function bulletRuns(bullets, baseColor) {
  const runs = [];
  bullets.forEach((raw, idx) => {
    const lineRuns = parseRichRuns(cleanBulletText(raw), baseColor, true);
    lineRuns.forEach((r, rIdx) => {
      runs.push({
        ...r,
        ...(rIdx === 0 ? { bullet: true } : {}),
        ...(rIdx === lineRuns.length - 1 && idx < bullets.length - 1 ? { breakLine: true } : {}),
      });
    });
  });
  return runs;
}

export function formatNumber(val, unit = "") {
  const clean = Object.is(val, -0) || Math.abs(val) < 1e-12 ? 0 : val;
  const neg = clean < 0;
  const abs = Math.abs(clean);
  let text;
  if (abs >= 1_000_000_000) text = `${+(abs / 1_000_000_000).toFixed(1)}B`;
  else if (abs >= 1_000_000) text = `${+(abs / 1_000_000).toFixed(1)}M`;
  else if (abs >= 10_000) text = `${+(abs / 1_000).toFixed(1)}k`;
  else if (Number.isInteger(abs)) text = abs.toLocaleString("en-US");
  else text = abs.toFixed(1);

  const sign = neg ? "-" : "";
  if (!unit) return `${sign}${text}`;
  const trimmed = unit.trim();
  if (trimmed === "$" || trimmed === "€" || trimmed === "£") return `${sign}${trimmed}${text}`;
  if (trimmed === "%") return `${sign}${text}%`;
  return `${sign}${text} ${trimmed}`;
}

function niceCeil(val) {
  if (val <= 0) return 10;
  const exp = Math.floor(Math.log10(val));
  const mag = Math.pow(10, exp);
  const norm = val / mag;
  const step = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10;
  return step * mag;
}

function niceStep(rawStep) {
  if (rawStep <= 0) return 1;
  const exp = Math.floor(Math.log10(rawStep));
  const mag = Math.pow(10, exp);
  const norm = rawStep / mag;
  const step = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10;
  return step * mag;
}

export function computeSignedAxis(values, ticks = 4) {
  const finite = values.filter((v) => typeof v === "number" && Number.isFinite(v));
  const rawMin = finite.length ? Math.min(...finite, 0) : 0;
  const rawMax = finite.length ? Math.max(...finite, 0) : 1;

  if (rawMin >= 0) {
    const max = niceCeil(Math.max(1, rawMax));
    const tickValues = [];
    for (let i = 0; i <= ticks; i++) tickValues.push((i / ticks) * max);
    return { min: 0, max, tickValues };
  }

  if (rawMax <= 0) {
    const minMag = niceCeil(Math.max(1, Math.abs(rawMin)));
    const tickValues = [];
    for (let i = 0; i <= ticks; i++) tickValues.push(-minMag + (i / ticks) * minMag);
    return { min: -minMag, max: 0, tickValues };
  }

  const step = niceStep((rawMax - rawMin) / ticks);
  const minTickIdx = Math.floor(rawMin / step);
  const maxTickIdx = Math.ceil(rawMax / step);
  const tickValues = [];
  for (let idx = minTickIdx; idx <= maxTickIdx; idx++) {
    tickValues.push(idx === 0 ? 0 : idx * step);
  }
  return { min: minTickIdx * step, max: maxTickIdx * step, tickValues };
}

export function adaptiveBulletSize(bullets, availH, base = 16) {
  const totalChars = bullets.reduce((acc, b) => acc + b.length, 0);
  const count = bullets.length;
  if (count >= 9 || totalChars > 680 || availH < 2.8) return Math.max(11.5, base - 4);
  if (count >= 6 || totalChars > 420 || availH < 3.6) return Math.max(13, base - 2.5);
  return base;
}

export function adaptiveTitleSize(title, maxSize = 25, minSize = 18) {
  const len = title.trim().length;
  if (len > 85) return minSize;
  if (len > 62) return Math.max(minSize, maxSize - 3);
  if (len > 42) return Math.max(minSize, maxSize - 1.5);
  return maxSize;
}

// ---------- Layout inference & tone palette ----------

export function inferLayout(slide, index, totalSlides) {
  if (slide.layout) return slide.layout;
  if (slide.chart) return "chart";
  if (slide.table) return "table";
  if (slide.metrics?.length) return "metrics";
  if (slide.quote) return "quote";
  if (slide.steps?.length) return "timeline";
  if (slide.columns?.length) return slide.columns.length === 2 ? "two-column" : "cards";

  const bullets = slide.bullets ?? [];
  if (index === 0) {
    const shortCoverBullets = bullets.length <= 2 && bullets.every((b) => b.length <= 60) && totalSlides > 1;
    if (bullets.length === 0 || shortCoverBullets) return "title";
  }
  if (bullets.length === 0) return "section";
  return "content";
}

export function paletteForTone(theme, tone) {
  const dark = tone === "dark";
  const bg = dark ? theme.darkBg : theme.background;
  const cardBg = dark ? theme.darkSurface : theme.surface;
  const subtleBg = dark ? mixHex(theme.darkSurface, theme.darkBg, 0.45) : theme.subtleSurface;
  const border = dark ? theme.darkBorder : theme.border;
  const text = dark ? theme.darkText : theme.text;
  const muted = dark ? theme.darkMuted : theme.muted;
  const accentText = ensureContrast(dark ? theme.highlight : theme.accent, bg, 3.4);
  const accentOnCard = ensureContrast(dark ? theme.highlight : theme.accent, cardBg, 3.2);
  const primaryBar = ensureContrast(theme.primary, bg, 1.8);
  const chartColors = theme.chartPalette.map((c) => ensureContrast(c, cardBg, 2.2));
  return {
    dark,
    bg,
    cardBg,
    subtleBg,
    border,
    text,
    muted,
    accentText,
    accentOnCard,
    primaryBar,
    chartColors,
  };
}

// ---------- Shared chrome (header, footer, callout) ----------

export function addHeaderAndFooter(elements, { theme, pal, slide, deckTitle, index, totalSlides, showSlideNumbers }) {
  // Subtle top accent bar
  elements.push({
    type: "shape",
    shape: "rect",
    x: 0,
    y: 0,
    w: SLIDE_WIDTH,
    h: 0.075,
    fill: theme.accent,
  });

  const padX = 0.72;
  const contentW = SLIDE_WIDTH - padX * 2;
  let cursorY = 0.34;

  if (slide.kicker?.trim()) {
    elements.push({
      type: "text",
      x: padX,
      y: cursorY,
      w: contentW,
      h: 0.24,
      runs: [{ text: slide.kicker.trim(), bold: true, color: pal.accentText }],
      fontFace: theme.bodyFont,
      fontSize: 10.5,
      bold: true,
      color: pal.accentText,
      uppercase: true,
      valign: "middle",
    });
    cursorY += 0.26;
  } else {
    cursorY = 0.4;
  }

  const titleSize = adaptiveTitleSize(slide.title, 25, 19);
  const titleH = slide.title.length > 68 ? 0.72 : 0.56;
  elements.push({
    type: "text",
    x: padX,
    y: cursorY,
    w: contentW,
    h: titleH,
    runs: [{ text: slide.title, bold: true, color: pal.text }],
    fontFace: theme.headingFont,
    fontSize: titleSize,
    bold: true,
    color: pal.text,
    valign: "middle",
  });
  cursorY += titleH + 0.02;

  if (slide.subtitle?.trim()) {
    elements.push({
      type: "text",
      x: padX,
      y: cursorY,
      w: contentW,
      h: 0.34,
      runs: [{ text: slide.subtitle.trim(), color: pal.muted }],
      fontFace: theme.bodyFont,
      fontSize: 13,
      color: pal.muted,
      valign: "top",
    });
    cursorY += 0.38;
  }

  elements.push({
    type: "shape",
    shape: "line",
    x: padX,
    y: cursorY + 0.06,
    w: contentW,
    h: 0,
    line: pal.border,
    lineWidth: 0.75,
  });

  // Footer
  elements.push({
    type: "shape",
    shape: "line",
    x: padX,
    y: 6.92,
    w: contentW,
    h: 0,
    line: pal.border,
    lineWidth: 0.5,
  });
  elements.push({
    type: "text",
    x: padX,
    y: 6.98,
    w: 8.6,
    h: 0.32,
    runs: [{ text: deckTitle, color: pal.muted }],
    fontFace: theme.bodyFont,
    fontSize: 9.5,
    color: pal.muted,
    valign: "middle",
  });
  if (showSlideNumbers !== false) {
    elements.push({
      type: "text",
      x: SLIDE_WIDTH - padX - 2.0,
      y: 6.98,
      w: 2.0,
      h: 0.32,
      runs: [{ text: `${String(index + 1).padStart(2, "0")} / ${String(totalSlides).padStart(2, "0")}`, color: pal.muted }],
      fontFace: theme.bodyFont,
      fontSize: 9.5,
      color: pal.muted,
      align: "right",
      valign: "middle",
    });
  }

  return {
    padX,
    contentW,
    bodyTop: cursorY + 0.22,
    bodyBottom: 6.72,
  };
}

export function addCalloutCard(elements, { x, y, w, h, callout, theme, pal }) {
  elements.push({
    type: "shape",
    shape: "roundRect",
    x,
    y,
    w,
    h,
    fill: pal.cardBg,
    line: pal.border,
    lineWidth: 0.9,
    rectRadius: 0.08,
  });
  elements.push({
    type: "shape",
    shape: "rect",
    x,
    y,
    w: 0.08,
    h,
    fill: theme.accent,
  });
  const innerX = x + 0.24;
  const innerW = w - 0.38;
  let textY = y + 0.16;
  if (callout.title?.trim()) {
    elements.push({
      type: "text",
      x: innerX,
      y: textY,
      w: innerW,
      h: 0.28,
      runs: [{ text: callout.title.trim(), bold: true, color: pal.accentOnCard }],
      fontFace: theme.bodyFont,
      fontSize: 11.5,
      bold: true,
      color: pal.accentOnCard,
      uppercase: true,
      valign: "middle",
    });
    textY += 0.32;
  }
  elements.push({
    type: "text",
    x: innerX,
    y: textY,
    w: innerW,
    h: Math.max(0.4, y + h - textY - 0.14),
    runs: parseRichRuns(callout.text, pal.text, true),
    fontFace: theme.bodyFont,
    fontSize: h < 1.15 ? 12 : 13.5,
    color: pal.text,
    lineSpacing: 1.25,
    valign: h < 1.15 ? "middle" : "top",
  });
}

// ---------- Individual layout compilers ----------

