import { cleanBulletText, formatNumber } from "./helpers.mjs";

const NUMERIC_CELL_RE = /^[+-]?[$€£¥]?\s*\d[\d,.]*(?:%|x|k|m|b|K|M|B)?$/;

export function isNumericCell(value) {
  return NUMERIC_CELL_RE.test(String(value ?? "").trim());
}

// ---------- Markdown export ----------

function escapeMdHtml(value) {
  return String(value ?? "").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeMdLine(value) {
  return escapeMdHtml(value).replace(/\r?\n+/g, " ").trim();
}

function escapeMdCell(value) {
  return escapeMdLine(value).replace(/\\/g, "\\\\").replace(/\|/g, "\\|");
}

export function presentationToMarkdown(artifact) {
  const title = escapeMdLine((artifact.title ?? "Presentation").replace(/\.pptx$/i, ""));
  const slides = artifact.slides ?? [];
  const blocks = [`# ${title}`];
  if (artifact.presentation?.subtitle) blocks.push(`_${escapeMdLine(artifact.presentation.subtitle)}_`);

  for (const s of slides) {
    const lines = [`## ${escapeMdLine(s.title)}`];
    if (s.subtitle) lines.push("", `_${escapeMdLine(s.subtitle)}_`);
    if (s.metrics?.length) {
      lines.push("", ...s.metrics.map((m) => `- **${escapeMdLine(m.value)}** — ${escapeMdLine(m.label)}${m.detail ? ` (${escapeMdLine(m.detail)})` : ""}`));
    }
    if (s.columns?.length) {
      for (const c of s.columns) {
        lines.push("", `### ${escapeMdLine(c.heading)}`);
        if (c.body) lines.push(escapeMdHtml(c.body));
        if (c.bullets?.length) lines.push(...c.bullets.map((b) => `- ${escapeMdLine(cleanBulletText(b))}`));
      }
    }
    if (s.table?.headers?.length) {
      lines.push(
        "",
        `| ${s.table.headers.map(escapeMdCell).join(" | ")} |`,
        `| ${s.table.headers.map(() => "---").join(" | ")} |`,
        ...s.table.rows.map((r) => `| ${s.table.headers.map((_, i) => escapeMdCell(r[i] ?? "")).join(" | ")} |`),
      );
    }
    if (s.chart?.categories?.length) {
      lines.push(
        "",
        `### ${escapeMdLine(s.chart.title || "Chart Data")}`,
        `| Category | ${s.chart.series.map((ser) => escapeMdCell(ser.name)).join(" | ")} |`,
        `| --- | ${s.chart.series.map(() => "---").join(" | ")} |`,
        ...s.chart.categories.map((cat, idx) => `| ${escapeMdCell(cat)} | ${s.chart.series.map((ser) => escapeMdCell(formatNumber(ser.values[idx] ?? 0, s.chart.unit))).join(" | ")} |`),
      );
    }
    if (s.steps?.length) {
      lines.push("", ...s.steps.map((st, idx) => `${idx + 1}. **${st.label ? `${escapeMdLine(st.label)}: ` : ""}${escapeMdLine(st.title)}**${st.detail ? ` — ${escapeMdLine(st.detail)}` : ""}`));
    }
    if (s.quote?.text) {
      lines.push("", `> "${escapeMdLine(s.quote.text)}"${s.quote.author ? ` — ${escapeMdLine(s.quote.author)}${s.quote.role ? `, ${escapeMdLine(s.quote.role)}` : ""}` : ""}`);
    }
    if (s.bullets?.length) {
      lines.push("", ...s.bullets.map((b) => `- ${escapeMdLine(cleanBulletText(b))}`));
    }
    if (s.callout?.text) {
      lines.push("", `> **${escapeMdLine(s.callout.title || "Note")}:** ${escapeMdLine(s.callout.text)}`);
    }
    if (s.notes?.trim()) {
      lines.push("", `Speaker notes: ${escapeMdHtml(s.notes.trim())}`);
    }
    blocks.push(lines.join("\n"));
  }

  return blocks.join("\n\n---\n\n") + "\n";
}

