import { SLIDE_HEIGHT, SLIDE_WIDTH } from "./themes.mjs";
import { adaptiveTitleSize, addCalloutCard, cleanBulletText, parseRichRuns } from "./helpers.mjs";
import { compileContentSlide } from "./slides-content.mjs";

export function compileTimelineSlide(elements, { slide, theme, pal, area }) {
  const steps = slide.steps ?? [];
  if (!steps.length) {
    compileContentSlide(elements, { slide, theme, pal, area });
    return;
  }

  const hasBottomCallout = Boolean(slide.callout?.text?.trim());
  const calloutH = hasBottomCallout ? 0.92 : 0;
  const availH = area.bodyBottom - area.bodyTop - (hasBottomCallout ? calloutH + 0.2 : 0);
  const count = steps.length;
  const perRow = count <= 5 ? count : Math.ceil(count / 2);
  const rows = Math.ceil(count / perRow);
  const rowGap = 0.24;
  const rowH = (availH - rowGap * (rows - 1)) / rows;

  for (let r = 0; r < rows; r++) {
    const slice = steps.slice(r * perRow, (r + 1) * perRow);
    const ry = area.bodyTop + r * (rowH + rowGap);
    const stepGap = 0.22;
    const stepW = (area.contentW - stepGap * (slice.length - 1)) / slice.length;
    const nodeSize = 0.46;
    const lineY = ry + nodeSize / 2;

    if (slice.length > 1) {
      elements.push({
        type: "shape",
        shape: "line",
        x: area.padX + stepW / 2,
        y: lineY,
        w: area.contentW - stepW,
        h: 0,
        line: theme.accent,
        lineWidth: 2,
      });
    }

    slice.forEach((st, c) => {
      const globalIdx = r * perRow + c;
      const sx = area.padX + c * (stepW + stepGap);
      const nodeX = sx + (stepW - nodeSize) / 2;
      const nodeColor = globalIdx % 2 === 0 ? theme.primary : theme.accent;
      const nodeTextColor = globalIdx % 2 === 0 ? theme.onPrimary : theme.onAccent;

      elements.push({
        type: "shape",
        shape: "ellipse",
        x: nodeX,
        y: ry,
        w: nodeSize,
        h: nodeSize,
        fill: nodeColor,
      });
      elements.push({
        type: "text",
        x: nodeX,
        y: ry,
        w: nodeSize,
        h: nodeSize,
        runs: [{ text: String(globalIdx + 1), bold: true, color: nodeTextColor }],
        fontFace: theme.bodyFont,
        fontSize: 12,
        bold: true,
        color: nodeTextColor,
        align: "center",
        valign: "middle",
      });

      const cardY = ry + nodeSize + 0.16;
      const cardH = Math.max(1.2, ry + rowH - cardY);
      elements.push({
        type: "shape",
        shape: "roundRect",
        x: sx,
        y: cardY,
        w: stepW,
        h: cardH,
        fill: pal.cardBg,
        line: pal.border,
        lineWidth: 0.8,
        rectRadius: 0.08,
      });

      let textY = cardY + 0.16;
      if (st.label?.trim()) {
        elements.push({
          type: "text",
          x: sx + 0.16,
          y: textY,
          w: stepW - 0.32,
          h: 0.24,
          runs: [{ text: st.label.trim(), bold: true, color: pal.accentOnCard }],
          fontFace: theme.bodyFont,
          fontSize: 9.5,
          bold: true,
          color: pal.accentOnCard,
          uppercase: true,
          align: "center",
          valign: "middle",
        });
        textY += 0.26;
      }

      elements.push({
        type: "text",
        x: sx + 0.16,
        y: textY,
        w: stepW - 0.32,
        h: 0.44,
        runs: [{ text: st.title, bold: true, color: pal.text }],
        fontFace: theme.headingFont,
        fontSize: rows > 1 || slice.length >= 5 ? 12.5 : 14,
        bold: true,
        color: pal.text,
        align: "center",
        valign: "top",
      });
      textY += 0.46;

      if (st.detail?.trim()) {
        elements.push({
          type: "text",
          x: sx + 0.16,
          y: textY,
          w: stepW - 0.32,
          h: Math.max(0.35, cardY + cardH - textY - 0.12),
          runs: [{ text: st.detail.trim(), color: pal.muted }],
          fontFace: theme.bodyFont,
          fontSize: rows > 1 || slice.length >= 5 ? 10.5 : 12,
          color: pal.muted,
          align: "center",
          lineSpacing: 1.2,
          valign: "top",
        });
      }
    });
  }

  if (hasBottomCallout) {
    addCalloutCard(elements, {
      x: area.padX,
      y: area.bodyBottom - calloutH,
      w: area.contentW,
      h: calloutH,
      callout: slide.callout,
      theme,
      pal,
    });
  }
}

export function compileQuoteSlide(elements, { slide, theme, pal }) {
  const quoteText = slide.quote?.text?.trim() || slide.subtitle?.trim() || slide.title;
  const author = slide.quote?.author?.trim() || "";
  const role = slide.quote?.role?.trim() || "";

  elements.push({
    type: "shape",
    shape: "rect",
    x: 0,
    y: 0,
    w: SLIDE_WIDTH,
    h: 0.08,
    fill: theme.accent,
  });
  elements.push({
    type: "shape",
    shape: "roundRect",
    x: 1.1,
    y: 1.15,
    w: SLIDE_WIDTH - 2.2,
    h: SLIDE_HEIGHT - 2.3,
    fill: pal.cardBg,
    line: pal.border,
    lineWidth: 0.9,
    rectRadius: 0.12,
  });
  elements.push({
    type: "shape",
    shape: "rect",
    x: 1.1,
    y: 1.15,
    w: 0.12,
    h: SLIDE_HEIGHT - 2.3,
    fill: theme.accent,
  });

  if (slide.title && slide.quote?.text) {
    elements.push({
      type: "text",
      x: 1.65,
      y: 1.48,
      w: SLIDE_WIDTH - 3.1,
      h: 0.3,
      runs: [{ text: slide.kicker?.trim() || slide.title, bold: true, color: pal.accentOnCard }],
      fontFace: theme.bodyFont,
      fontSize: 11,
      bold: true,
      color: pal.accentOnCard,
      uppercase: true,
    });
  }

  elements.push({
    type: "text",
    x: 1.65,
    y: 1.82,
    w: 1.0,
    h: 0.72,
    runs: [{ text: "“", bold: true, color: pal.accentOnCard }],
    fontFace: "Georgia",
    fontSize: 54,
    bold: true,
    color: pal.accentOnCard,
  });

  const qSize = quoteText.length > 220 ? 19 : quoteText.length > 130 ? 22 : 26;
  elements.push({
    type: "text",
    x: 1.65,
    y: 2.38,
    w: SLIDE_WIDTH - 3.3,
    h: 2.65,
    runs: [{ text: quoteText, italic: true, color: pal.text }],
    fontFace: theme.headingFont,
    fontSize: qSize,
    italic: true,
    color: pal.text,
    lineSpacing: 1.28,
    valign: "middle",
  });

  if (author || role) {
    elements.push({
      type: "shape",
      shape: "rect",
      x: 1.65,
      y: 5.2,
      w: 0.9,
      h: 0.05,
      fill: theme.accent,
    });
    const runs = [];
    if (author) runs.push({ text: author, bold: true, color: pal.text });
    if (author && role) runs.push({ text: `  —  ${role}`, color: pal.muted });
    else if (role) runs.push({ text: role, color: pal.muted });
    elements.push({
      type: "text",
      x: 1.65,
      y: 5.36,
      w: SLIDE_WIDTH - 3.3,
      h: 0.45,
      runs,
      fontFace: theme.bodyFont,
      fontSize: 13.5,
      color: pal.text,
      valign: "middle",
    });
  }
}

export const CLOSING_ITEMS_PER_SLIDE = 8;

export function extractClosingItems(slide) {
  const bullets = (slide.bullets ?? []).map(cleanBulletText).filter(Boolean);
  const steps = slide.steps ?? [];
  return steps.length
    ? steps.map((s) => (s.detail ? `${s.title} — ${s.detail}` : s.title))
    : bullets;
}

export function compileClosingSlide(elements, { slide, theme, pal, presentation, pageItems, itemOffset = 0 }) {
  elements.push({
    type: "shape",
    shape: "rect",
    x: SLIDE_WIDTH - 0.22,
    y: 0,
    w: 0.22,
    h: SLIDE_HEIGHT,
    fill: theme.accent,
  });

  const visible = pageItems ?? extractClosingItems(slide);
  const hasItems = visible.length > 0;
  const leftW = hasItems ? 5.6 : 10.8;
  const leftX = 0.85;

  if (slide.kicker?.trim()) {
    elements.push({
      type: "text",
      x: leftX,
      y: 1.35,
      w: leftW,
      h: 0.3,
      runs: [{ text: slide.kicker.trim(), bold: true, color: pal.accentText }],
      fontFace: theme.bodyFont,
      fontSize: 11.5,
      bold: true,
      color: pal.accentText,
      uppercase: true,
    });
  }

  elements.push({
    type: "text",
    x: leftX,
    y: 1.78,
    w: leftW,
    h: 1.6,
    runs: [{ text: slide.title, bold: true, color: pal.text }],
    fontFace: theme.headingFont,
    fontSize: adaptiveTitleSize(slide.title, 36, 26),
    bold: true,
    color: pal.text,
    lineSpacing: 1.15,
  });

  elements.push({
    type: "shape",
    shape: "rect",
    x: leftX,
    y: 3.55,
    w: 1.3,
    h: 0.08,
    fill: theme.accent,
  });

  if (slide.subtitle?.trim()) {
    elements.push({
      type: "text",
      x: leftX,
      y: 3.85,
      w: leftW,
      h: 1.2,
      runs: [{ text: slide.subtitle.trim(), color: pal.muted }],
      fontFace: theme.bodyFont,
      fontSize: 16,
      color: pal.muted,
      lineSpacing: 1.26,
    });
  }

  if (hasItems) {
    const rightX = 6.9;
    const rightW = 5.45;
    const compact = visible.length > 6;
    const gap = compact ? 0.1 : 0.16;
    const startY = compact ? 0.95 : 1.35;
    const areaH = compact ? 5.25 : 4.75;
    const rowH = Math.min(compact ? 0.72 : 0.88, (areaH - gap * (visible.length - 1)) / visible.length);
    const badgeH = compact && rowH < 0.62 ? 0.3 : 0.34;
    const badgeW = compact && rowH < 0.62 ? 0.35 : 0.38;
    visible.forEach((item, idx) => {
      const y = startY + idx * (rowH + gap);
      elements.push({
        type: "shape",
        shape: "roundRect",
        x: rightX,
        y,
        w: rightW,
        h: rowH,
        fill: pal.cardBg,
        line: pal.border,
        lineWidth: 0.8,
        rectRadius: 0.08,
      });
      elements.push({
        type: "shape",
        shape: "roundRect",
        x: rightX + 0.18,
        y: y + (rowH - badgeH) / 2,
        w: badgeW,
        h: badgeH,
        fill: theme.accent,
        rectRadius: 0.06,
      });
      elements.push({
        type: "text",
        x: rightX + 0.18,
        y: y + (rowH - badgeH) / 2,
        w: badgeW,
        h: badgeH,
        runs: [{ text: String(itemOffset + idx + 1).padStart(2, "0"), bold: true, color: theme.onAccent }],
        fontFace: theme.bodyFont,
        fontSize: compact ? 9.5 : 10.5,
        bold: true,
        color: theme.onAccent,
        align: "center",
        valign: "middle",
      });
      elements.push({
        type: "text",
        x: rightX + 0.18 + badgeW + 0.12,
        y: y + (compact ? 0.04 : 0.06),
        w: rightW - (0.34 + badgeW + 0.12),
        h: rowH - (compact ? 0.08 : 0.12),
        runs: parseRichRuns(item, pal.text, true),
        fontFace: theme.bodyFont,
        fontSize: compact ? (item.length > 90 ? 11 : 12) : item.length > 90 ? 12 : 13.5,
        color: pal.text,
        valign: "middle",
      });
    });
  }

  const metaParts = [presentation.author?.trim(), presentation.date?.trim()].filter(Boolean);
  if (metaParts.length) {
    elements.push({
      type: "text",
      x: leftX,
      y: 6.55,
      w: 11.4,
      h: 0.4,
      runs: [{ text: metaParts.join("  ·  "), color: pal.muted }],
      fontFace: theme.bodyFont,
      fontSize: 12,
      color: pal.muted,
      valign: "middle",
    });
  }
}

// ---------- Main presentation compiler ----------

