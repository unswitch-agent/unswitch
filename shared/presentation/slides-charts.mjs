import { pickContrastText } from "./themes.mjs";
import { adaptiveBulletSize, addCalloutCard, bulletRuns, cleanBulletText, computeSignedAxis, formatNumber } from "./helpers.mjs";
import { compileContentSlide } from "./slides-content.mjs";

export function compileChartSlide(elements, { slide, theme, pal, area }) {
  const ch = slide.chart;
  if (!ch) {
    compileContentSlide(elements, { slide, theme, pal, area });
    return;
  }

  const bullets = (slide.bullets ?? []).map(cleanBulletText).filter(Boolean);
  const hasSideNotes = bullets.length > 0 || Boolean(slide.callout?.text?.trim());
  const availH = area.bodyBottom - area.bodyTop;
  const gap = 0.3;
  const chartW = hasSideNotes ? area.contentW * 0.63 : area.contentW;
  const chartX = area.padX;
  const chartY = area.bodyTop;

  // Chart card container
  elements.push({
    type: "shape",
    shape: "roundRect",
    x: chartX,
    y: chartY,
    w: chartW,
    h: availH,
    fill: pal.cardBg,
    line: pal.border,
    lineWidth: 0.85,
    rectRadius: 0.08,
  });

  let innerTop = chartY + 0.2;
  if (ch.title?.trim()) {
    elements.push({
      type: "text",
      x: chartX + 0.26,
      y: innerTop,
      w: chartW - 0.52,
      h: 0.3,
      runs: [{ text: ch.title.trim(), bold: true, color: pal.text }],
      fontFace: theme.headingFont,
      fontSize: 13.5,
      bold: true,
      color: pal.text,
      valign: "middle",
    });
    innerTop += 0.34;
  }

  // Series legend (when multi-series or stacked)
  if (ch.series.length > 1 || ch.type === "stacked-bar") {
    const legH = 0.26;
    const itemW = Math.min(2.2, (chartW - 0.52) / ch.series.length);
    ch.series.forEach((ser, sIdx) => {
      const lx = chartX + 0.26 + sIdx * itemW;
      const color = pal.chartColors[sIdx % pal.chartColors.length];
      elements.push({
        type: "shape",
        shape: "roundRect",
        x: lx,
        y: innerTop + 0.06,
        w: 0.14,
        h: 0.14,
        fill: color,
        rectRadius: 0.03,
      });
      elements.push({
        type: "text",
        x: lx + 0.2,
        y: innerTop,
        w: itemW - 0.24,
        h: legH,
        runs: [{ text: ser.name, color: pal.muted }],
        fontFace: theme.bodyFont,
        fontSize: 9.5,
        color: pal.muted,
        valign: "middle",
      });
    });
    innerTop += 0.32;
  }

  const plotX = chartX + (ch.type === "horizontal-bar" || ch.type === "stacked-bar" ? 1.85 : 0.85);
  const plotRight = chartX + chartW - 0.35;
  const plotW = Math.max(1.5, plotRight - plotX);
  const plotY = innerTop + 0.14;
  const plotBottom = chartY + availH - 0.52;
  const plotH = Math.max(1.2, plotBottom - plotY);
  const catCount = ch.categories.length;
  const serCount = ch.series.length;

  if (ch.type === "bar" || ch.type === "line") {
    const allVals = ch.series.flatMap((s) => s.values);
    const axis = computeSignedAxis(allVals, 4);
    const hasNeg = axis.min < 0;
    const dataPlotBottom = hasNeg ? plotBottom - 0.24 : plotBottom;
    const dataPlotH = Math.max(0.95, dataPlotBottom - plotY);
    const span = Math.max(1e-9, axis.max - axis.min);
    const valToY = (v) => dataPlotBottom - ((v - axis.min) / span) * dataPlotH;
    const zeroY = valToY(0);

    for (const tv of axis.tickValues) {
      const gy = valToY(tv);
      const isZero = Math.abs(tv) < 1e-9;
      elements.push({
        type: "shape",
        shape: "line",
        x: plotX,
        y: gy,
        w: plotW,
        h: 0,
        line: isZero ? pal.muted : pal.border,
        lineWidth: isZero ? 0.9 : 0.5,
      });
      elements.push({
        type: "text",
        x: chartX + 0.14,
        y: gy - 0.13,
        w: plotX - chartX - 0.22,
        h: 0.26,
        runs: [{ text: formatNumber(tv, ch.unit), color: pal.muted }],
        fontFace: theme.bodyFont,
        fontSize: 9,
        color: pal.muted,
        align: "right",
        valign: "middle",
      });
    }

    const slotW = plotW / catCount;
    if (ch.type === "bar") {
      const groupW = slotW * 0.72;
      const barGap = serCount > 1 ? 0.04 : 0;
      const barW = Math.max(0.08, (groupW - barGap * (serCount - 1)) / serCount);
      const showLabels = catCount * serCount <= 16;

      ch.categories.forEach((cat, cIdx) => {
        const groupX = plotX + cIdx * slotW + (slotW - groupW) / 2;
        ch.series.forEach((ser, sIdx) => {
          const rawVal = ser.values[cIdx] ?? 0;
          const val = Number.isFinite(rawVal) ? rawVal : 0;
          const isZero = Math.abs(val) < 1e-12;
          const bx = groupX + sIdx * (barW + barGap);
          let by;
          let barH;
          if (isZero) {
            barH = 0.03;
            by = zeroY - 0.015;
          } else if (val > 0) {
            const topY = valToY(val);
            barH = Math.max(0.03, zeroY - topY);
            by = zeroY - barH;
          } else {
            const botY = valToY(val);
            barH = Math.max(0.03, botY - zeroY);
            by = zeroY;
          }
          const color = pal.chartColors[sIdx % pal.chartColors.length];
          elements.push({
            type: "shape",
            shape: "rect",
            x: bx,
            y: by,
            w: barW,
            h: barH,
            fill: color,
          });
          if (showLabels) {
            const labelY = val < 0
              ? Math.min(plotBottom - 0.2, by + barH + 0.02)
              : Math.max(plotY - 0.24, by - 0.24);
            elements.push({
              type: "text",
              x: bx - 0.12,
              y: labelY,
              w: barW + 0.24,
              h: 0.22,
              runs: [{ text: formatNumber(val, ch.unit), bold: true, color: pal.text }],
              fontFace: theme.bodyFont,
              fontSize: catCount > 7 ? 8.5 : 9.5,
              bold: true,
              color: pal.text,
              align: "center",
              valign: val < 0 ? "top" : "bottom",
            });
          }
        });
        elements.push({
          type: "text",
          x: plotX + cIdx * slotW,
          y: plotBottom + 0.06,
          w: slotW,
          h: 0.34,
          runs: [{ text: cat, color: pal.muted }],
          fontFace: theme.bodyFont,
          fontSize: catCount > 8 ? 8.5 : 9.5,
          color: pal.muted,
          align: "center",
          valign: "top",
        });
      });
    } else {
      // Line chart (supports signed values cleanly around zero baseline)
      const pointX = (cIdx) => plotX + (cIdx + 0.5) * slotW;
      const pointY = (val) => valToY(Number.isFinite(val) ? val : 0);
      const showLabels = catCount * serCount <= 16;

      ch.categories.forEach((cat, cIdx) => {
        elements.push({
          type: "text",
          x: plotX + cIdx * slotW,
          y: plotBottom + 0.06,
          w: slotW,
          h: 0.34,
          runs: [{ text: cat, color: pal.muted }],
          fontFace: theme.bodyFont,
          fontSize: catCount > 8 ? 8.5 : 9.5,
          color: pal.muted,
          align: "center",
          valign: "top",
        });
      });

      ch.series.forEach((ser, sIdx) => {
        const color = pal.chartColors[sIdx % pal.chartColors.length];
        for (let i = 0; i < catCount - 1; i++) {
          const x1 = pointX(i);
          const y1 = pointY(ser.values[i] ?? 0);
          const x2 = pointX(i + 1);
          const y2 = pointY(ser.values[i + 1] ?? 0);
          elements.push({
            type: "shape",
            shape: "line",
            x: Math.min(x1, x2),
            y: Math.min(y1, y2),
            w: Math.max(0.001, Math.abs(x2 - x1)),
            h: Math.abs(y2 - y1),
            flipV: y2 < y1,
            line: color,
            lineWidth: 2.25,
          });
        }
        for (let i = 0; i < catCount; i++) {
          const rawVal = ser.values[i] ?? 0;
          const val = Number.isFinite(rawVal) ? rawVal : 0;
          const cx = pointX(i);
          const cy = pointY(val);
          const dot = 0.12;
          elements.push({
            type: "shape",
            shape: "ellipse",
            x: cx - dot / 2,
            y: cy - dot / 2,
            w: dot,
            h: dot,
            fill: color,
            line: pal.cardBg,
            lineWidth: 1.5,
          });
          if (showLabels) {
            const labelY = val < 0
              ? Math.min(plotBottom - 0.2, cy + 0.08)
              : Math.max(plotY - 0.24, cy - 0.28);
            elements.push({
              type: "text",
              x: cx - 0.42,
              y: labelY,
              w: 0.84,
              h: 0.22,
              runs: [{ text: formatNumber(val, ch.unit), bold: true, color: pal.text }],
              fontFace: theme.bodyFont,
              fontSize: 8.5,
              bold: true,
              color: pal.text,
              align: "center",
              valign: val < 0 ? "top" : "bottom",
            });
          }
        }
      });
    }
  } else {
    // horizontal-bar or stacked-bar
    const rowSlotH = plotH / catCount;
    const isStacked = ch.type === "stacked-bar";
    const allVals = ch.series.flatMap((s) => s.values);
    const axis = isStacked ? { min: 0, max: 100, tickValues: [0, 25, 50, 75, 100] } : computeSignedAxis(allVals, 4);
    const hasNeg = !isStacked && axis.min < 0;
    const leftLabelPad = hasNeg ? 0.72 : 0;
    const rightLabelPad = isStacked ? 0 : 0.72;
    const barPlotX = plotX + leftLabelPad;
    const barPlotW = Math.max(1.0, plotW - leftLabelPad - rightLabelPad);
    const span = Math.max(1e-9, axis.max - axis.min);
    const valToX = (v) => barPlotX + ((v - axis.min) / span) * barPlotW;
    const zeroX = valToX(0);

    // Subtle vertical gridlines
    for (const tv of axis.tickValues) {
      const gx = valToX(tv);
      const isZero = Math.abs(tv) < 1e-9;
      elements.push({
        type: "shape",
        shape: "line",
        x: gx,
        y: plotY,
        w: 0,
        h: plotH,
        line: isZero ? pal.muted : pal.border,
        lineWidth: isZero ? 0.9 : 0.5,
      });
      elements.push({
        type: "text",
        x: gx - 0.4,
        y: plotBottom + 0.06,
        w: 0.8,
        h: 0.26,
        runs: [{ text: isStacked ? `${tv}%` : formatNumber(tv, ch.unit), color: pal.muted }],
        fontFace: theme.bodyFont,
        fontSize: 8.5,
        color: pal.muted,
        align: "center",
        valign: "top",
      });
    }

    ch.categories.forEach((cat, cIdx) => {
      const slotY = plotY + cIdx * rowSlotH;
      elements.push({
        type: "text",
        x: chartX + 0.16,
        y: slotY,
        w: plotX - chartX - 0.26,
        h: rowSlotH,
        runs: [{ text: cat, bold: true, color: pal.text }],
        fontFace: theme.bodyFont,
        fontSize: catCount > 8 ? 9 : 10.5,
        bold: true,
        color: pal.text,
        align: "right",
        valign: "middle",
      });

      if (isStacked) {
        const barH = Math.min(0.42, rowSlotH * 0.62);
        const by = slotY + (rowSlotH - barH) / 2;
        const sum = ch.series.reduce((acc, s) => acc + Math.max(0, s.values[cIdx] ?? 0), 0) || 1;
        let curX = plotX;
        ch.series.forEach((ser, sIdx) => {
          const val = Math.max(0, ser.values[cIdx] ?? 0);
          const pct = (val / sum) * 100;
          const segW = (val / sum) * barPlotW;
          if (segW > 0.01) {
            const color = pal.chartColors[sIdx % pal.chartColors.length];
            elements.push({
              type: "shape",
              shape: "rect",
              x: curX,
              y: by,
              w: segW,
              h: barH,
              fill: color,
            });
            if (segW >= 0.48) {
              elements.push({
                type: "text",
                x: curX,
                y: by,
                w: segW,
                h: barH,
                runs: [{ text: `${Math.round(pct)}%`, bold: true, color: pickContrastText(color, "111827", "FFFFFF") }],
                fontFace: theme.bodyFont,
                fontSize: 8.5,
                bold: true,
                color: pickContrastText(color, "111827", "FFFFFF"),
                align: "center",
                valign: "middle",
              });
            }
          }
          curX += segW;
        });
      } else {
        const groupH = rowSlotH * 0.7;
        const barGap = serCount > 1 ? 0.03 : 0;
        const barH = Math.min(0.38, Math.max(0.1, (groupH - barGap * (serCount - 1)) / serCount));
        const startY = slotY + (rowSlotH - (barH * serCount + barGap * (serCount - 1))) / 2;
        ch.series.forEach((ser, sIdx) => {
          const rawVal = ser.values[cIdx] ?? 0;
          const val = Number.isFinite(rawVal) ? rawVal : 0;
          const isZero = Math.abs(val) < 1e-12;
          const targetX = valToX(val);
          let bx;
          let bw;
          if (isZero) {
            bw = 0.03;
            bx = zeroX - 0.015;
          } else if (val > 0) {
            bw = Math.max(0.03, targetX - zeroX);
            bx = zeroX;
          } else {
            bw = Math.max(0.03, zeroX - targetX);
            bx = zeroX - bw;
          }
          const by = startY + sIdx * (barH + barGap);
          const color = pal.chartColors[sIdx % pal.chartColors.length];
          elements.push({
            type: "shape",
            shape: "rect",
            x: bx,
            y: by,
            w: bw,
            h: barH,
            fill: color,
          });
          const isNeg = !isZero && val < 0;
          elements.push({
            type: "text",
            x: isNeg ? bx - 0.72 : bx + bw + 0.08,
            y: by - 0.02,
            w: isNeg ? 0.64 : 0.72,
            h: barH + 0.04,
            runs: [{ text: formatNumber(val, ch.unit), bold: true, color: pal.text }],
            fontFace: theme.bodyFont,
            fontSize: 9,
            bold: true,
            color: pal.text,
            align: isNeg ? "right" : "left",
            valign: "middle",
          });
        });
      }
    });
  }

  if (hasSideNotes) {
    const sideX = chartX + chartW + gap;
    const sideW = area.contentW - chartW - gap;
    let curY = chartY;
    if (bullets.length) {
      const boxH = slide.callout?.text?.trim() ? Math.max(2.0, availH - 1.55) : availH;
      elements.push({
        type: "shape",
        shape: "roundRect",
        x: sideX,
        y: curY,
        w: sideW,
        h: boxH,
        fill: pal.cardBg,
        line: pal.border,
        lineWidth: 0.8,
        rectRadius: 0.08,
      });
      elements.push({
        type: "text",
        x: sideX + 0.22,
        y: curY + 0.2,
        w: sideW - 0.44,
        h: boxH - 0.4,
        runs: bulletRuns(bullets, pal.text),
        fontFace: theme.bodyFont,
        fontSize: adaptiveBulletSize(bullets, boxH - 0.4, 13.5),
        color: pal.text,
        paraSpaceAfter: 9,
        lineSpacing: 1.22,
        valign: "top",
      });
      curY += boxH + 0.2;
    }
    if (slide.callout?.text?.trim()) {
      addCalloutCard(elements, {
        x: sideX,
        y: curY,
        w: sideW,
        h: Math.max(0.95, chartY + availH - curY),
        callout: slide.callout,
        theme,
        pal,
      });
    }
  }
}

