import {
  CHART_TYPES,
  MAX_BULLETS_PER_SLIDE,
  MAX_CHART_CATEGORIES,
  MAX_CHART_SERIES,
  MAX_COLUMNS,
  MAX_METRICS,
  MAX_NOTES_CHARS,
  MAX_SLIDES,
  MAX_STEPS,
  MAX_TABLE_COLS,
  MAX_TABLE_ROWS,
  SLIDE_LAYOUTS,
  normalizeHex,
} from "./themes.mjs";

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

export function validatePresentationSource(source) {
  if (!isPlainObject(source)) throw new Error("Invalid presentation source.");
  if (typeof source.title !== "string" || !source.title.trim()) {
    throw new Error("Provide a document title.");
  }
  const slides = source.slides ?? [];
  if (!Array.isArray(slides) || !slides.length) {
    throw new Error("Provide at least one slide.");
  }
  if (slides.length > MAX_SLIDES) {
    throw new Error(`Presentations are limited to ${MAX_SLIDES} slides.`);
  }

  const presentation = isPlainObject(source.presentation) ? source.presentation : {};
  if (isPlainObject(presentation.customTheme)) {
    for (const key of ["primary", "accent", "secondary", "background", "surface", "text"]) {
      if (presentation.customTheme[key] !== undefined) {
        normalizeHex(presentation.customTheme[key], `customTheme.${key}`);
      }
    }
  }

  for (let idx = 0; idx < slides.length; idx++) {
    const item = slides[idx];
    if (!isPlainObject(item) || typeof item.title !== "string") {
      throw new Error("Each slide must include a text title.");
    }
    if (item.layout !== undefined && !SLIDE_LAYOUTS.includes(item.layout)) {
      throw new Error(`Slide ${idx + 1} has an unsupported layout "${String(item.layout)}".`);
    }
    if (item.tone !== undefined && item.tone !== "light" && item.tone !== "dark") {
      throw new Error(`Slide ${idx + 1} tone must be "light" or "dark".`);
    }
    if (item.bullets !== undefined && !Array.isArray(item.bullets)) {
      throw new Error("Slide bullets must be a list of strings.");
    }
    const bullets = Array.isArray(item.bullets) ? item.bullets : [];
    if (bullets.length > MAX_BULLETS_PER_SLIDE) {
      throw new Error(`Each slide is limited to ${MAX_BULLETS_PER_SLIDE} bullet points.`);
    }
    if (bullets.some((text) => typeof text !== "string")) {
      throw new Error("Each slide bullet must be a string.");
    }

    for (const optText of ["kicker", "subtitle", "notes"]) {
      if (item[optText] !== undefined && typeof item[optText] !== "string") {
        throw new Error(`Slide ${idx + 1} ${optText} must be text.`);
      }
    }
    if (typeof item.notes === "string" && item.notes.length > MAX_NOTES_CHARS) {
      throw new Error(`Slide ${idx + 1} notes exceed ${MAX_NOTES_CHARS} characters.`);
    }

    if (item.columns !== undefined) {
      if (!Array.isArray(item.columns) || item.columns.length === 0 || item.columns.length > MAX_COLUMNS) {
        throw new Error(`Slide ${idx + 1} columns must contain 1 to ${MAX_COLUMNS} items.`);
      }
      for (const col of item.columns) {
        if (!isPlainObject(col) || typeof col.heading !== "string") {
          throw new Error(`Each column on slide ${idx + 1} must include a heading.`);
        }
        if (col.body !== undefined && typeof col.body !== "string") {
          throw new Error(`Column body on slide ${idx + 1} must be text.`);
        }
        if (col.bullets !== undefined) {
          if (!Array.isArray(col.bullets) || col.bullets.length > 20 || col.bullets.some((b) => typeof b !== "string")) {
            throw new Error(`Column bullets on slide ${idx + 1} must be at most 20 strings.`);
          }
        }
      }
    }

    if (item.metrics !== undefined) {
      if (!Array.isArray(item.metrics) || item.metrics.length === 0 || item.metrics.length > MAX_METRICS) {
        throw new Error(`Slide ${idx + 1} metrics must contain 1 to ${MAX_METRICS} items.`);
      }
      for (const metric of item.metrics) {
        if (!isPlainObject(metric) || typeof metric.value !== "string" || typeof metric.label !== "string") {
          throw new Error(`Each metric on slide ${idx + 1} requires value and label.`);
        }
        if (metric.detail !== undefined && typeof metric.detail !== "string") {
          throw new Error(`Metric detail on slide ${idx + 1} must be text.`);
        }
      }
    }

    if (item.table !== undefined) {
      if (!isPlainObject(item.table) || !Array.isArray(item.table.headers) || !Array.isArray(item.table.rows)) {
        throw new Error(`Table on slide ${idx + 1} must provide headers and rows.`);
      }
      const cols = item.table.headers.length;
      if (cols === 0 || cols > MAX_TABLE_COLS || item.table.headers.some((h) => typeof h !== "string")) {
        throw new Error(`Table on slide ${idx + 1} must have 1 to ${MAX_TABLE_COLS} string headers.`);
      }
      if (item.table.rows.length > MAX_TABLE_ROWS) {
        throw new Error(`Table on slide ${idx + 1} is limited to ${MAX_TABLE_ROWS} rows.`);
      }
      for (const row of item.table.rows) {
        if (!Array.isArray(row) || row.length > cols || row.some((c) => typeof c !== "string")) {
          throw new Error(`Each table row on slide ${idx + 1} must fit ${cols} string cells.`);
        }
      }
    }

    if (item.chart !== undefined) {
      const ch = item.chart;
      if (!isPlainObject(ch) || !CHART_TYPES.includes(ch.type)) {
        throw new Error(`Chart on slide ${idx + 1} must specify a valid type (${CHART_TYPES.join(", ")}).`);
      }
      if (!Array.isArray(ch.categories) || ch.categories.length === 0 || ch.categories.length > MAX_CHART_CATEGORIES || ch.categories.some((c) => typeof c !== "string")) {
        throw new Error(`Chart on slide ${idx + 1} must have 1 to ${MAX_CHART_CATEGORIES} category labels.`);
      }
      if (!Array.isArray(ch.series) || ch.series.length === 0 || ch.series.length > MAX_CHART_SERIES) {
        throw new Error(`Chart on slide ${idx + 1} must have 1 to ${MAX_CHART_SERIES} series.`);
      }
      for (const ser of ch.series) {
        if (!isPlainObject(ser) || typeof ser.name !== "string" || !Array.isArray(ser.values) || ser.values.length !== ch.categories.length) {
          throw new Error(`Each chart series on slide ${idx + 1} must match the number of categories.`);
        }
        if (ser.values.some((v) => typeof v !== "number" || !Number.isFinite(v))) {
          throw new Error(`Chart values on slide ${idx + 1} must be finite numbers.`);
        }
        if (ch.type === "stacked-bar" && ser.values.some((v) => v < 0)) {
          throw new Error(`Stacked-bar chart values on slide ${idx + 1} must be zero or positive.`);
        }
      }
      if (ch.title !== undefined && typeof ch.title !== "string") {
        throw new Error(`Chart title on slide ${idx + 1} must be text.`);
      }
      if (ch.unit !== undefined && typeof ch.unit !== "string") {
        throw new Error(`Chart unit on slide ${idx + 1} must be text.`);
      }
    }

    if (item.steps !== undefined) {
      if (!Array.isArray(item.steps) || item.steps.length === 0 || item.steps.length > MAX_STEPS) {
        throw new Error(`Slide ${idx + 1} steps must contain 1 to ${MAX_STEPS} items.`);
      }
      for (const st of item.steps) {
        if (!isPlainObject(st) || typeof st.title !== "string") {
          throw new Error(`Each step on slide ${idx + 1} requires a title.`);
        }
        if ((st.label !== undefined && typeof st.label !== "string") || (st.detail !== undefined && typeof st.detail !== "string")) {
          throw new Error(`Step label and detail on slide ${idx + 1} must be text.`);
        }
      }
    }

    if (item.quote !== undefined) {
      if (!isPlainObject(item.quote) || typeof item.quote.text !== "string") {
        throw new Error(`Quote on slide ${idx + 1} requires text.`);
      }
      if ((item.quote.author !== undefined && typeof item.quote.author !== "string") || (item.quote.role !== undefined && typeof item.quote.role !== "string")) {
        throw new Error(`Quote author and role on slide ${idx + 1} must be text.`);
      }
    }

    if (item.callout !== undefined) {
      if (!isPlainObject(item.callout) || typeof item.callout.text !== "string") {
        throw new Error(`Callout on slide ${idx + 1} requires text.`);
      }
      if (item.callout.title !== undefined && typeof item.callout.title !== "string") {
        throw new Error(`Callout title on slide ${idx + 1} must be text.`);
      }
    }
  }

  return { title: source.title.trim(), slides, presentation };
}

// ---------- Text & formatting helpers ----------

