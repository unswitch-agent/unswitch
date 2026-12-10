import { SLIDE_HEIGHT, SLIDE_WIDTH, ensureContrast } from "./themes.mjs";
import { adaptiveBulletSize, adaptiveTitleSize, addCalloutCard, bulletRuns, cleanBulletText, parseRichRuns } from "./helpers.mjs";

export function compileTitleSlide(elements, { slide, theme, pal, presentation }) {
  const accent = theme.accent;
  const panelFill = pal.dark ? pal.cardBg : pal.subtleBg;

  // Right geometric architectural panel
  elements.push({
    type: "shape",
    shape: "rect",
    x: 9.75,
    y: 0,
    w: SLIDE_WIDTH - 9.75,
    h: SLIDE_HEIGHT,
    fill: panelFill,
  });
  elements.push({
    type: "shape",
    shape: "rect",
    x: 9.75,
    y: 0,
    w: 0.1,
    h: SLIDE_HEIGHT,
    fill: accent,
  });
  // Decorative subtle geometric accent blocks on right panel
  elements.push({
    type: "shape",
    shape: "roundRect",
    x: 10.45,
    y: 1.2,
    w: 2.15,
    h: 2.15,
    fill: accent,
    fillOpacity: 0.22,
    rectRadius: 0.18,
  });
  elements.push({
    type: "shape",
    shape: "roundRect",
    x: 10.95,
    y: 3.75,
    w: 1.65,
    h: 1.65,
    fill: theme.secondary,
    fillOpacity: 0.25,
    rectRadius: 0.18,
  });

  const leftX = 0.85;
  const leftW = 8.3;
  let y = 1.45;

  if (slide.kicker?.trim()) {
    elements.push({
      type: "text",
      x: leftX,
      y,
      w: leftW,
      h: 0.32,
      runs: [{ text: slide.kicker.trim(), bold: true, color: pal.accentText }],
      fontFace: theme.bodyFont,
      fontSize: 12,
      bold: true,
      color: pal.accentText,
      uppercase: true,
      valign: "middle",
    });
    y += 0.44;
  }

  const titleSize = adaptiveTitleSize(slide.title, 40, 28);
  const titleH = slide.title.length > 48 ? 1.85 : 1.35;
  elements.push({
    type: "text",
    x: leftX,
    y,
    w: leftW,
    h: titleH,
    runs: [{ text: slide.title, bold: true, color: pal.text }],
    fontFace: theme.headingFont,
    fontSize: titleSize,
    bold: true,
    color: pal.text,
    valign: "top",
    lineSpacing: 1.12,
  });
  y += titleH + 0.18;

  elements.push({
    type: "shape",
    shape: "rect",
    x: leftX,
    y,
    w: 1.35,
    h: 0.08,
    fill: accent,
  });
  y += 0.26;

  const subText = slide.subtitle?.trim() || presentation.subtitle?.trim() || "";
  if (subText) {
    elements.push({
      type: "text",
      x: leftX,
      y,
      w: leftW,
      h: 0.95,
      runs: [{ text: subText, color: pal.muted }],
      fontFace: theme.bodyFont,
      fontSize: 17,
      color: pal.muted,
      valign: "top",
      lineSpacing: 1.25,
    });
    y += 1.0;
  }

  const bullets = (slide.bullets ?? []).map(cleanBulletText).filter(Boolean);
  if (bullets.length) {
    elements.push({
      type: "text",
      x: leftX,
      y: Math.min(y, 5.1),
      w: leftW,
      h: 1.35,
      runs: bulletRuns(bullets, pal.muted),
      fontFace: theme.bodyFont,
      fontSize: bullets.length > 3 ? 13 : 14.5,
      color: pal.muted,
      paraSpaceAfter: 6,
      valign: "top",
    });
  }

  const metaParts = [presentation.author?.trim(), presentation.date?.trim()].filter(Boolean);
  if (metaParts.length) {
    elements.push({
      type: "text",
      x: leftX,
      y: 6.55,
      w: leftW,
      h: 0.4,
      runs: [{ text: metaParts.join("  ·  "), color: pal.muted }],
      fontFace: theme.bodyFont,
      fontSize: 12,
      color: pal.muted,
      valign: "middle",
    });
  }
}

export function compileSectionSlide(elements, { slide, theme, pal, index }) {
  const panelFill = pal.dark ? pal.cardBg : pal.subtleBg;
  elements.push({
    type: "shape",
    shape: "rect",
    x: 0,
    y: 0,
    w: 0.22,
    h: SLIDE_HEIGHT,
    fill: theme.accent,
  });
  elements.push({
    type: "shape",
    shape: "roundRect",
    x: 9.8,
    y: 1.5,
    w: 2.7,
    h: 4.5,
    fill: panelFill,
    ...(pal.dark ? {} : { line: pal.border, lineWidth: 0.75 }),
    rectRadius: 0.16,
  });

  const numLabel = slide.kicker?.trim() || `Section ${String(index + 1).padStart(2, "0")}`;
  elements.push({
    type: "text",
    x: 1.0,
    y: 1.85,
    w: 8.4,
    h: 0.36,
    runs: [{ text: numLabel, bold: true, color: pal.accentText }],
    fontFace: theme.bodyFont,
    fontSize: 13,
    bold: true,
    color: pal.accentText,
    uppercase: true,
    valign: "middle",
  });
  elements.push({
    type: "text",
    x: 1.0,
    y: 2.35,
    w: 8.4,
    h: 1.65,
    runs: [{ text: slide.title, bold: true, color: pal.text }],
    fontFace: theme.headingFont,
    fontSize: adaptiveTitleSize(slide.title, 36, 26),
    bold: true,
    color: pal.text,
    valign: "top",
    lineSpacing: 1.15,
  });
  elements.push({
    type: "shape",
    shape: "rect",
    x: 1.0,
    y: 4.18,
    w: 1.4,
    h: 0.08,
    fill: theme.accent,
  });
  if (slide.subtitle?.trim()) {
    elements.push({
      type: "text",
      x: 1.0,
      y: 4.46,
      w: 8.4,
      h: 1.0,
      runs: [{ text: slide.subtitle.trim(), color: pal.muted }],
      fontFace: theme.bodyFont,
      fontSize: 16,
      color: pal.muted,
      lineSpacing: 1.28,
      valign: "top",
    });
  }
  const bullets = (slide.bullets ?? []).map(cleanBulletText).filter(Boolean);
  if (bullets.length) {
    elements.push({
      type: "text",
      x: 1.0,
      y: 5.2,
      w: 8.4,
      h: 1.5,
      runs: bulletRuns(bullets, pal.muted),
      fontFace: theme.bodyFont,
      fontSize: 14,
      color: pal.muted,
      paraSpaceAfter: 6,
    });
  }
}

export function compileContentSlide(elements, { slide, theme, pal, area }) {
  const bullets = (slide.bullets ?? []).map(cleanBulletText).filter(Boolean);
  const hasCallout = Boolean(slide.callout?.text?.trim());
  const availH = area.bodyBottom - area.bodyTop;

  if (hasCallout) {
    const gap = 0.35;
    const leftW = area.contentW * 0.62;
    const rightW = area.contentW - leftW - gap;
    if (bullets.length) {
      elements.push({
        type: "shape",
        shape: "roundRect",
        x: area.padX,
        y: area.bodyTop,
        w: leftW,
        h: availH,
        fill: pal.cardBg,
        line: pal.border,
        lineWidth: 0.75,
        rectRadius: 0.08,
      });
      elements.push({
        type: "text",
        x: area.padX + 0.3,
        y: area.bodyTop + 0.25,
        w: leftW - 0.56,
        h: availH - 0.5,
        runs: bulletRuns(bullets, pal.text),
        fontFace: theme.bodyFont,
        fontSize: adaptiveBulletSize(bullets, availH - 0.5, 16),
        color: pal.text,
        paraSpaceAfter: 12,
        lineSpacing: 1.25,
        valign: "top",
      });
    }
    addCalloutCard(elements, {
      x: bullets.length ? area.padX + leftW + gap : area.padX,
      y: area.bodyTop,
      w: bullets.length ? rightW : area.contentW,
      h: Math.min(availH, 3.8),
      callout: slide.callout,
      theme,
      pal,
    });
    return;
  }

  // Polished structured rows when 2..5 concise bullets
  if (bullets.length >= 2 && bullets.length <= 5) {
    const gap = 0.16;
    const rowH = Math.min(1.05, (availH - gap * (bullets.length - 1)) / bullets.length);
    const totalH = rowH * bullets.length + gap * (bullets.length - 1);
    const startY = area.bodyTop + Math.max(0, (availH - totalH) * 0.18);
    bullets.forEach((b, idx) => {
      const y = startY + idx * (rowH + gap);
      elements.push({
        type: "shape",
        shape: "roundRect",
        x: area.padX,
        y,
        w: area.contentW,
        h: rowH,
        fill: pal.cardBg,
        line: pal.border,
        lineWidth: 0.75,
        rectRadius: 0.08,
      });
      elements.push({
        type: "shape",
        shape: "rect",
        x: area.padX,
        y,
        w: 0.09,
        h: rowH,
        fill: idx % 2 === 0 ? theme.accent : theme.primary,
      });
      elements.push({
        type: "text",
        x: area.padX + 0.28,
        y: y + 0.06,
        w: area.contentW - 0.48,
        h: rowH - 0.12,
        runs: parseRichRuns(b, pal.text, true),
        fontFace: theme.bodyFont,
        fontSize: b.length > 130 ? 13.5 : 15.5,
        color: pal.text,
        valign: "middle",
        lineSpacing: 1.2,
      });
    });
    return;
  }

  if (bullets.length) {
    elements.push({
      type: "shape",
      shape: "roundRect",
      x: area.padX,
      y: area.bodyTop,
      w: area.contentW,
      h: availH,
      fill: pal.cardBg,
      line: pal.border,
      lineWidth: 0.75,
      rectRadius: 0.08,
    });
    elements.push({
      type: "text",
      x: area.padX + 0.32,
      y: area.bodyTop + 0.26,
      w: area.contentW - 0.64,
      h: availH - 0.52,
      runs: bulletRuns(bullets, pal.text),
      fontFace: theme.bodyFont,
      fontSize: adaptiveBulletSize(bullets, availH - 0.52, 16.5),
      color: pal.text,
      paraSpaceAfter: 11,
      lineSpacing: 1.24,
      valign: "top",
    });
  }
}

export function compileColumnsSlide(elements, { slide, theme, pal, area, asCards }) {
  const columns = slide.columns?.length
    ? slide.columns
    : (slide.bullets ?? []).map((b, i) => ({ heading: `Point ${i + 1}`, body: cleanBulletText(b) }));

  if (!columns.length) {
    compileContentSlide(elements, { slide, theme, pal, area });
    return;
  }

  const hasBottomCallout = Boolean(slide.callout?.text?.trim());
  const calloutH = hasBottomCallout ? 0.96 : 0;
  const gridH = area.bodyBottom - area.bodyTop - (hasBottomCallout ? calloutH + 0.22 : 0);
  const count = columns.length;
  const colsPerRow = asCards
    ? count <= 3 ? count : count === 4 ? 2 : 3
    : count <= 3 ? count : 3;
  const rowCount = Math.ceil(count / colsPerRow);
  const gapX = 0.28;
  const gapY = 0.24;
  const cardH = (gridH - gapY * (rowCount - 1)) / rowCount;

  columns.forEach((col, idx) => {
    const r = Math.floor(idx / colsPerRow);
    const c = idx % colsPerRow;
    const rowCols = r === rowCount - 1 && count % colsPerRow !== 0 ? count % colsPerRow : colsPerRow;
    const cardW = (area.contentW - gapX * (rowCols - 1)) / rowCols;
    const x = area.padX + c * (cardW + gapX);
    const y = area.bodyTop + r * (cardH + gapY);
    const headerTone = idx % 2 === 0 ? theme.primary : theme.accent;
    const headerText = idx % 2 === 0 ? theme.onPrimary : theme.onAccent;

    elements.push({
      type: "shape",
      shape: "roundRect",
      x,
      y,
      w: cardW,
      h: cardH,
      fill: pal.cardBg,
      line: pal.border,
      lineWidth: 0.85,
      rectRadius: 0.08,
    });

    let innerTop = y + 0.22;
    if (asCards) {
      // Numbered badge + heading
      elements.push({
        type: "shape",
        shape: "roundRect",
        x: x + 0.22,
        y: y + 0.2,
        w: 0.42,
        h: 0.34,
        fill: headerTone,
        rectRadius: 0.06,
      });
      elements.push({
        type: "text",
        x: x + 0.22,
        y: y + 0.2,
        w: 0.42,
        h: 0.34,
        runs: [{ text: String(idx + 1).padStart(2, "0"), bold: true, color: headerText }],
        fontFace: theme.bodyFont,
        fontSize: 11,
        bold: true,
        color: headerText,
        align: "center",
        valign: "middle",
      });
      elements.push({
        type: "text",
        x: x + 0.74,
        y: y + 0.16,
        w: cardW - 0.94,
        h: 0.42,
        runs: [{ text: col.heading, bold: true, color: pal.text }],
        fontFace: theme.headingFont,
        fontSize: rowCount > 1 ? 14 : 16,
        bold: true,
        color: pal.text,
        valign: "middle",
      });
      innerTop = y + 0.72;
    } else {
      // Full colored top header band for two-column / comparison
      const bandH = 0.52;
      elements.push({
        type: "shape",
        shape: "rect",
        x,
        y,
        w: cardW,
        h: bandH,
        fill: headerTone,
      });
      elements.push({
        type: "text",
        x: x + 0.24,
        y: y + 0.05,
        w: cardW - 0.48,
        h: bandH - 0.1,
        runs: [{ text: col.heading, bold: true, color: headerText }],
        fontFace: theme.headingFont,
        fontSize: 15.5,
        bold: true,
        color: headerText,
        valign: "middle",
      });
      innerTop = y + bandH + 0.2;
    }

    const bodyParts = [];
    if (col.body?.trim()) {
      bodyParts.push(...parseRichRuns(col.body.trim(), pal.text, true));
      if (col.bullets?.length) bodyParts[bodyParts.length - 1].breakLine = true;
    }
    if (col.bullets?.length) {
      bodyParts.push(...bulletRuns(col.bullets, pal.text));
    }
    if (bodyParts.length) {
      const textH = Math.max(0.4, y + cardH - innerTop - 0.18);
      const countLines = (col.bullets?.length ?? 0) + (col.body ? 2 : 0);
      elements.push({
        type: "text",
        x: x + 0.24,
        y: innerTop,
        w: cardW - 0.48,
        h: textH,
        runs: bodyParts,
        fontFace: theme.bodyFont,
        fontSize: rowCount > 1 || countLines > 5 ? 12.5 : 14.5,
        color: pal.text,
        paraSpaceAfter: 8,
        lineSpacing: 1.24,
        valign: "top",
      });
    }
  });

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

export function compileMetricsSlide(elements, { slide, theme, pal, area }) {
  const metrics = slide.metrics ?? [];
  if (!metrics.length) {
    compileContentSlide(elements, { slide, theme, pal, area });
    return;
  }

  const bullets = (slide.bullets ?? []).map(cleanBulletText).filter(Boolean);
  const hasBottom = Boolean(slide.callout?.text?.trim()) || bullets.length > 0;
  const bottomH = slide.callout?.text?.trim() ? 0.96 : bullets.length ? 1.15 : 0;
  const gridH = area.bodyBottom - area.bodyTop - (hasBottom ? bottomH + 0.22 : 0);

  const count = metrics.length;
  const colsPerRow = count <= 4 ? count : Math.ceil(count / 2);
  const rows = Math.ceil(count / colsPerRow);
  const gapX = 0.26;
  const gapY = 0.24;
  const cardH = Math.min(3.55, (gridH - gapY * (rows - 1)) / rows);
  const startY = area.bodyTop + Math.max(0, (gridH - (cardH * rows + gapY * (rows - 1))) * 0.25);

  metrics.forEach((m, idx) => {
    const r = Math.floor(idx / colsPerRow);
    const c = idx % colsPerRow;
    const rowCols = r === rows - 1 && count % colsPerRow !== 0 ? count % colsPerRow : colsPerRow;
    const cardW = (area.contentW - gapX * (rowCols - 1)) / rowCols;
    const x = area.padX + c * (cardW + gapX);
    const y = startY + r * (cardH + gapY);
    const barColor = idx % 2 === 0 ? theme.accent : theme.primary;
    const valColor = ensureContrast(idx % 2 === 0 ? theme.accent : theme.primary, pal.cardBg, 3.0);

    elements.push({
      type: "shape",
      shape: "roundRect",
      x,
      y,
      w: cardW,
      h: cardH,
      fill: pal.cardBg,
      line: pal.border,
      lineWidth: 0.85,
      rectRadius: 0.08,
    });
    elements.push({
      type: "shape",
      shape: "rect",
      x,
      y,
      w: cardW,
      h: 0.08,
      fill: barColor,
    });

    const valSize = m.value.length > 9 ? 22 : rows > 1 ? 28 : count <= 3 ? 38 : 32;
    const valH = rows > 1 ? 0.65 : 0.95;
    elements.push({
      type: "text",
      x: x + 0.22,
      y: y + 0.26,
      w: cardW - 0.44,
      h: valH,
      runs: [{ text: m.value, bold: true, color: valColor }],
      fontFace: theme.headingFont,
      fontSize: valSize,
      bold: true,
      color: valColor,
      valign: "middle",
    });
    elements.push({
      type: "text",
      x: x + 0.22,
      y: y + 0.26 + valH + 0.04,
      w: cardW - 0.44,
      h: 0.44,
      runs: [{ text: m.label, bold: true, color: pal.text }],
      fontFace: theme.bodyFont,
      fontSize: rows > 1 ? 12.5 : 14,
      bold: true,
      color: pal.text,
      valign: "top",
    });
    if (m.detail?.trim()) {
      const detY = y + 0.26 + valH + 0.48;
      elements.push({
        type: "text",
        x: x + 0.22,
        y: detY,
        w: cardW - 0.44,
        h: Math.max(0.32, y + cardH - detY - 0.14),
        runs: [{ text: m.detail.trim(), color: pal.muted }],
        fontFace: theme.bodyFont,
        fontSize: 11.5,
        color: pal.muted,
        lineSpacing: 1.2,
        valign: "top",
      });
    }
  });

  if (slide.callout?.text?.trim()) {
    addCalloutCard(elements, {
      x: area.padX,
      y: area.bodyBottom - bottomH,
      w: area.contentW,
      h: bottomH,
      callout: slide.callout,
      theme,
      pal,
    });
  } else if (bullets.length) {
    elements.push({
      type: "text",
      x: area.padX,
      y: area.bodyBottom - bottomH,
      w: area.contentW,
      h: bottomH,
      runs: bulletRuns(bullets, pal.text),
      fontFace: theme.bodyFont,
      fontSize: 13.5,
      color: pal.text,
      paraSpaceAfter: 5,
    });
  }
}

export function compileTableSlide(elements, { slide, theme, pal, area }) {
  const tbl = slide.table;
  if (!tbl) {
    compileContentSlide(elements, { slide, theme, pal, area });
    return;
  }

  const hasBottomCallout = Boolean(slide.callout?.text?.trim());
  const calloutH = hasBottomCallout ? 0.92 : 0;
  const tblH = area.bodyBottom - area.bodyTop - (hasBottomCallout ? calloutH + 0.2 : 0);

  const weights = tbl.headers.map((h, colIdx) => {
    let maxLen = h.length;
    for (const row of tbl.rows) {
      maxLen = Math.max(maxLen, String(row[colIdx] ?? "").length);
    }
    return Math.min(48, Math.max(6, maxLen));
  });
  const totalW = weights.reduce((a, b) => a + b, 0) || 1;
  const colW = weights.map((w) => +(area.contentW * (w / totalW)).toFixed(3));
  // Fix rounding drift on last column so sum === area.contentW
  const colSum = colW.slice(0, -1).reduce((a, b) => a + b, 0);
  colW[colW.length - 1] = +(area.contentW - colSum).toFixed(3);

  const cols = tbl.headers.length;
  const rows = tbl.rows.length;
  const fontSize = cols <= 5 && rows <= 8 ? 11.5 : cols <= 7 && rows <= 12 ? 10.5 : 9.5;

  elements.push({
    type: "table",
    x: area.padX,
    y: area.bodyTop,
    w: area.contentW,
    h: tblH,
    colW,
    headerBg: theme.primary,
    headerColor: theme.onPrimary,
    rowBg: pal.cardBg,
    altRowBg: pal.subtleBg,
    borderColor: pal.border,
    textColor: pal.text,
    mutedColor: pal.muted,
    fontFace: theme.bodyFont,
    fontSize,
    headers: tbl.headers,
    rows: tbl.rows.map((r) => tbl.headers.map((_, i) => r[i] ?? "")),
  });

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

