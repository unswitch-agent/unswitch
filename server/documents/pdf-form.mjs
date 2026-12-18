// Only loaded by the offline document worker. PDF.js appends a revision to the
// original PDF, so printed page contents and unrelated form controls stay intact.
import { AnnotationEditorType, Util } from "pdfjs-dist/legacy/build/pdf.mjs";
import { passivePdfCopy, safeNoteContent } from "../files/binary-inspectors.mjs";
import { hasPdfHeader, loadOfflinePdf, MAX_PDF_EXTRACT_BYTES, MAX_PDF_PAGES_PER_CALL } from "./pdf-extract.mjs";

class FormError extends Error {}

function fieldType(a) {
  if (a.fieldType === "Sig") return "signature";
  if (a.fieldType === "Tx") return "text";
  if (a.fieldType === "Ch") return "choice";
  if (a.checkBox) return "checkbox";
  if (a.radioButton) return "radio";
  return "unsupported";
}

function editable(a) {
  return a.fieldName && !a.readOnly && !a.hidden && !a.password && !["signature", "unsupported"].includes(fieldType(a));
}

function displayedRect(view, [x1, y1, x2, y2]) {
  return Util.normalizeRect([...view.convertToViewportPoint(x1, y1), ...view.convertToViewportPoint(x2, y2)]);
}

async function pagePreview(doc, page) {
  const size = page.getViewport({ scale: 1 });
  const scale = Math.min(2, 1400 / Math.max(size.width, size.height));
  const viewport = page.getViewport({ scale });
  const target = doc.canvasFactory.create(Math.ceil(viewport.width), Math.ceil(viewport.height));
  try {
    await page.render({ canvasContext: target.context, viewport }).promise;
    const png = target.canvas.toBuffer("image/png");
    if (png.length > 3 * 1024 * 1024) throw new FormError("Preview too large. Inspect the page without a preview.");
    return png.toString("base64");
  } finally {
    doc.canvasFactory.destroy(target);
  }
}

async function inspect(doc, { page: number = 1, preview }) {
  if (!Number.isInteger(number) || number < 1 || number > doc.numPages) throw new FormError("Choose a page in the PDF.");
  const page = await doc.getPage(number);
  const view = page.getViewport({ scale: 1 });
  const annotations = await page.getAnnotations();
  const fields = annotations.filter(a => a.subtype === "Widget" && !a.hidden).map(a => ({
    name: a.fieldName, label: a.alternativeText || undefined, type: fieldType(a),
    readOnly: !editable(a), required: a.required || undefined, maxLength: a.maxLen || undefined,
    multiline: a.multiLine || undefined, value: a.password ? undefined : a.fieldValue,
    options: a.options, exportValue: a.exportValue ?? a.buttonValue, rect: displayedRect(view, a.rect),
  }));
  const labels = [];
  for (const item of (await page.getTextContent()).items) {
    if (!item.str?.trim()) continue;
    const [x, y] = view.convertToViewportPoint(item.transform[4], item.transform[5]);
    labels.push({ text: item.str, x: Math.round(x), baseline: Math.round(y), width: Math.round(item.width * page.userUnit) });
  }
  const inspection = JSON.stringify({
    page: number, pageCount: doc.numPages, width: view.width, height: view.height,
    units: "Displayed points from top left. Rectangles are [left, top, right, bottom].",
    fields, labels,
    placedText: annotations.filter(a => a.subtype === "FreeText").map(a => ({
      text: a.contentsObj?.str, rect: displayedRect(view, a.rect),
    })),
  });
  if (inspection.length > 180_000) throw new FormError("This page has too many labels or fields to inspect.");
  return { ok: true, inspection, preview: preview === true ? await pagePreview(doc, page) : undefined };
}

function setField(doc, widgets, value) {
  if (!widgets.length) throw new FormError("Unknown field. Inspect the form and use the exact field name.");
  const type = fieldType(widgets[0]);
  if (widgets.some(a => !editable(a) || fieldType(a) !== type)) throw new FormError("This field is read-only or unsupported.");
  if (type === "radio" && !widgets.some(a => a.buttonValue === value)) throw new FormError("Invalid radio option.");
  for (const a of widgets) {
    let stored = value;
    if (type === "text") {
      if (a.maxLen && value.length > a.maxLen) throw new FormError("Text exceeds the field's maximum length.");
      if (!a.multiLine && /[\r\n]/.test(value)) throw new FormError("This field accepts one line of text.");
    } else if (type === "checkbox") {
      if (value !== a.exportValue && value !== "Off") throw new FormError("Use the checkbox export value or Off.");
      stored = value === a.exportValue;
    } else if (type === "radio") {
      stored = value === a.buttonValue;
    } else if (!a.options.some(option => option.exportValue === value)) {
      throw new FormError("Invalid selection. Use the exact choice export value.");
    }
    doc.annotationStorage.setValue(a.id, { value: stored });
  }
}

function placeText(doc, page, entry, index) {
  const { x, y, text, font_size: size = 11 } = entry;
  const view = page.getViewport({ scale: 1 });
  if (typeof text !== "string" || !text.trim() || text.length > 500 || /[\u0000-\u001f]/.test(text) ||
      !Number.isFinite(size) || size < 5 || size > 72 || !Number.isFinite(x) || !Number.isFinite(y) ||
      x < 0 || y < 0 || x >= view.width || y + 1.35 * size > view.height) {
    throw new FormError("Use a single line of text inside the page with a font size of 5–72 points.");
  }
  // PDF.js creates a printable Helvetica appearance inside this transparent box.
  // Transform both corners to account for page rotations and nonzero crop origins.
  const right = Math.min(view.width, x + (text.length + 1) * size);
  const rect = Util.normalizeRect([
    ...view.convertToPdfPoint(x, y), ...view.convertToPdfPoint(right, y + 1.35 * size),
  ]);
  const fontSize = size / page.userUnit;
  doc.annotationStorage.setValue("pdfjs_internal_editor_" + index, {
    annotationType: AnnotationEditorType.FREETEXT, pageIndex: page.pageNumber - 1,
    color: [0, 0, 0], rotation: page.rotate, fontSize, rect, value: text,
  });
  return { text, rect, fontSize };
}

async function verifyCopy(bytes, pageCount, checks) {
  // Read back every edit. NeedAppearances can report hasAppearance even when
  // the viewer must supply the text glyphs itself.
  let viewerDependent = false;
  const task = loadOfflinePdf(new Uint8Array(bytes));
  try {
    const copy = await task.promise;
    if (copy.numPages !== pageCount) throw new FormError("The PDF page count changed.");
    for (const { number, expected, additions, existing } of checks) {
      const page = await copy.getPage(number);
      const annotations = await page.getAnnotations();
      for (const { id, value } of expected) {
        const a = annotations.find(item => item.id === id);
        const actual = a?.fieldValue;
        if (Array.isArray(actual) ? actual.length !== 1 || actual[0] !== value : actual !== value) {
          throw new FormError("A field could not be saved. Check the field type and value.");
        }
        if (value.trim() && a.fieldType === "Tx" && !a.textContent?.length) viewerDependent = true;
        if (value && !a.hasAppearance && !a.checkBox && !a.radioButton) {
          throw new FormError("A filled field has no visible appearance.");
        }
      }
      const notes = annotations.filter(a => a.subtype === "FreeText" && !existing.has(a.id));
      for (const { text, rect, fontSize } of additions) {
        const match = notes.findIndex(a => a.contentsObj?.str === text && a.hasAppearance &&
          a.defaultAppearanceData.fontSize >= fontSize - 0.05 && a.rect.every((v, i) => Math.abs(v - rect[i]) < 0.05));
        if (match < 0) throw new FormError("Placed text could not be displayed. Check the available space and characters.");
        notes.splice(match, 1);
      }
    }
    return viewerDependent;
  } finally {
    await task.destroy();
  }
}

async function fill(doc, { fields = [], placements = [] }) {
  if (!Array.isArray(fields) || !Array.isArray(placements) || fields.length + placements.length < 1 ||
      fields.length + placements.length > 500) throw new FormError("Supply between 1 and 500 field values or placements.");
  if (doc.numPages > MAX_PDF_PAGES_PER_CALL) throw new FormError("PDF forms are limited to 200 pages.");
  const byName = new Map();
  for (const item of fields) {
    if (typeof item?.name !== "string" || !item.name || byName.has(item.name) ||
        typeof item.value !== "string" || item.value.includes("\0") || item.value.length > 10_000) {
      throw new FormError("Use each field name once with a string value.");
    }
    byName.set(item.name, { value: item.value, widgets: [] });
  }
  for (const entry of placements) {
    if (!Number.isInteger(entry?.page) || entry.page < 1 || entry.page > doc.numPages) throw new FormError("Invalid placement page.");
  }

  const checks = [];
  for (let number = 1; number <= doc.numPages; number++) {
    if (!fields.length && !placements.some(entry => entry.page === number)) continue;
    const page = await doc.getPage(number);
    const annotations = await page.getAnnotations();
    const expected = [];
    for (const a of annotations) {
      if (a.subtype !== "Widget") continue;
      const field = byName.get(a.fieldName);
      if (!field) continue;
      field.widgets.push(a);
      expected.push({ id: a.id, value: field.value });
    }
    const additions = [];
    for (const [index, entry] of placements.entries()) {
      if (entry.page !== number) continue;
      const note = placeText(doc, page, entry, index);
      if (annotations.some(a => a.subtype === "Widget" && !a.hidden && Util.intersect(note.rect, a.rect))) {
        throw new FormError("Placed text overlaps a form control. Use its exact field name or choose a blank area.");
      }
      additions.push(note);
    }
    if (expected.length || additions.length) {
      checks.push({ number, expected, additions, existing: new Set(annotations.map(a => a.id)) });
    }
  }
  // A logical field (especially a radio group) can span multiple pages.
  for (const field of byName.values()) setField(doc, field.widgets, field.value);
  const bytes = Buffer.from(await doc.saveDocument());
  if (bytes.length > MAX_PDF_EXTRACT_BYTES) throw new FormError("The filled PDF exceeds 20 MiB.");
  const viewerDependent = await verifyCopy(bytes, doc.numPages, checks);
  return { ok: true, viewerDependent, base64: bytes.toString("base64") };
}

export async function processPdfForm(bytes, msg) {
  let task;
  const copying = msg.op === "validate-pdf-copy";
  try {
    if (bytes.length > MAX_PDF_EXTRACT_BYTES || !hasPdfHeader(bytes)) throw new FormError("Invalid or oversized PDF.");
    if (copying && (!/^%PDF-(?:1\.[0-7]|2\.0)\s/.test(bytes.subarray(0, 10).toString("latin1")) ||
        !/%%EOF[\t\r\n\f ]*$/.test(bytes.subarray(-1024).toString("latin1")))) {
      throw new FormError("This PDF is incomplete or has unsupported trailing data.");
    }
    task = loadOfflinePdf(new Uint8Array(bytes), copying);
    const doc = await task.promise;
    if (msg.op === "inspect-pdf-form") return await inspect(doc, msg);
    const { info } = await doc.getMetadata();
    if (info.EncryptFilterName || info.IsXFAPresent) {
      throw new FormError("Use an unlocked standard PDF without XFA.");
    }
    // An exact copy preserves signatures. Editing a signed document would invalidate them.
    if (!copying && (bytes.includes("/ByteRange") || (await doc.getSignatures())?.length)) {
      throw new FormError("Use an unsigned, unlocked standard PDF without XFA.");
    }
    // The original is retained, so reject active content rather than carrying it into a generated file.
    // PDF.js hasJSActions() also flags blank signatures whose actions property
    // is absent. Test actual catalog and field actions instead.
    const passive = copying ? passivePdfCopy(bytes, (await doc.getOpenAction())?.has("dest") === true) : safeNoteContent("pdf", bytes);
    if (!passive || await doc.getJSActions() ||
        (await doc.getFieldObjects())?.values().some(group => group.some(field => field.actions))) {
      throw new FormError("This PDF contains active or unsupported content. Request a passive copy.");
    }
    if (copying) {
      if ((await doc.getAttachments())?.size) throw new FormError("Choose a PDF without embedded files.");
      await doc.getPage(1);
      return { ok: true, passive: true };
    }
    return await fill(doc, msg);
  } catch (err) {
    const error = err instanceof FormError ? err.message : err?.name === "PasswordException"
      ? "The PDF is password-protected." : copying ? "This PDF could not be verified." : "This PDF could not be processed. Check that it is a valid, supported form.";
    return { ok: false, error };
  } finally {
    await task?.destroy();
  }
}
