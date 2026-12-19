// Only loaded by the offline document worker. PDF.js appends a revision to the
// original PDF, so printed page contents and unrelated form controls stay intact.
import { AnnotationEditorType, Util } from "pdfjs-dist/legacy/build/pdf.mjs";
import { passivePdfCopy, safeNoteContent } from "../files/binary-inspectors.mjs";
import { hasPdfHeader, loadOfflinePdf, MAX_PDF_EXTRACT_BYTES, MAX_PDF_PAGES_PER_CALL, renderPageToPng } from "./pdf-extract.mjs";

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

function displayedRect(view, rect) {
  if (!Array.isArray(rect) || rect.length !== 4 || !rect.every(Number.isFinite)) return undefined;
  return Util.normalizeRect([...view.convertToViewportPoint(rect[0], rect[1]), ...view.convertToViewportPoint(rect[2], rect[3])]);
}

function fieldGroupsOf(fieldObjects) {
  if (fieldObjects instanceof Map) return [...fieldObjects.values()];
  if (fieldObjects && typeof fieldObjects === "object") return Object.values(fieldObjects);
  return [];
}

function openActionHasDest(openAction) {
  if (openAction instanceof Map) return openAction.has("dest");
  return Boolean(openAction && typeof openAction === "object" && "dest" in openAction);
}

function jsActionKeys(jsActions) {
  if (jsActions instanceof Map) return [...jsActions.keys()];
  if (jsActions && typeof jsActions === "object") return Object.keys(jsActions);
  return [];
}

async function pagePreview(doc, page) {
  try {
    const { png } = await renderPageToPng(doc, page, { maxEdge: 1400, maxScale: 2 });
    return png.toString("base64");
  } catch (err) {
    if (err?.code !== "preview-too-large") throw err;
    try {
      const { png } = await renderPageToPng(doc, page, { maxEdge: 960, maxScale: 2 });
      return png.toString("base64");
    } catch (retryErr) {
      if (retryErr?.code === "preview-too-large") {
        throw new FormError("Preview too large. Inspect the page without a preview.");
      }
      throw retryErr;
    }
  }
}

async function inspect(doc, { page: number = 1, preview }, bytes) {
  if (!Number.isInteger(number) || number < 1 || number > doc.numPages) throw new FormError("Choose a page in the PDF.");
  const page = await doc.getPage(number);
  try {
    const view = page.getViewport({ scale: 1 });
    const annotations = await page.getAnnotations();
    let fillError;
    try {
      await classifyFillInput(doc, bytes);
    } catch (err) {
      if (err instanceof FormError) fillError = err.message;
      else throw err;
    }
    const fields = annotations.filter(a => a.subtype === "Widget" && !a.hidden).map(a => ({
      name: a.fieldName, label: a.alternativeText || undefined, type: fieldType(a),
      readOnly: !editable(a), required: a.required || undefined, maxLength: a.maxLen || undefined,
      multiline: a.multiLine || undefined, value: a.password ? undefined : a.fieldValue,
      options: a.options, exportValue: a.exportValue ?? a.buttonValue, rect: displayedRect(view, a.rect),
    }));
    const labels = [];
    for (const item of (await page.getTextContent()).items) {
      if (!item.str?.trim() || !Array.isArray(item.transform) || item.transform.length < 6) continue;
      const [x, y] = view.convertToViewportPoint(item.transform[4], item.transform[5]);
      labels.push({ text: item.str, x: Math.round(x), baseline: Math.round(y), width: Math.round(item.width * page.userUnit) });
    }
    let previewBase64;
    let previewError;
    if (preview === true) {
      try {
        previewBase64 = await pagePreview(doc, page);
      } catch (err) {
        if (err instanceof FormError) {
          previewError = err.message;
        } else {
          console.error("[pdf-form] preview failed:", err instanceof Error ? err.name : typeof err);
          previewError = "Could not render a preview image for this page.";
        }
      }
    }
    const inspection = JSON.stringify({
      page: number, pageCount: doc.numPages, width: view.width, height: view.height,
      units: "Displayed points from top left. Rectangles are [left, top, right, bottom].",
      ...(fillError ? { fillError } : {}),
      ...(previewError ? { previewError } : {}),
      fields, labels,
      placedText: annotations.filter(a => a.subtype === "FreeText").map(a => ({
        text: a.contentsObj?.str, rect: displayedRect(view, a.rect),
      })),
    });
    if (inspection.length > 180_000) throw new FormError("This page has too many labels or fields to inspect.");
    return { ok: true, inspection, preview: previewBase64 };
  } finally {
    page.cleanup();
  }
}

function stripPdfStringsAndComments(raw) {
  let out = "";
  let idx = 0;
  while (idx < raw.length) {
    const ch = raw[idx];
    if (ch === "(") {
      let depth = 1;
      out += " ";
      idx++;
      while (idx < raw.length && depth > 0) {
        const c = raw[idx];
        if (c === "\\") {
          idx += 2;
          continue;
        }
        if (c === "(") depth++;
        else if (c === ")") depth--;
        idx++;
      }
      continue;
    }
    if (ch === "%") {
      while (idx < raw.length && raw[idx] !== "\n" && raw[idx] !== "\r") idx++;
      out += " ";
      continue;
    }
    out += ch;
    idx++;
  }
  return out;
}

function inspectByteRangeUsageRights(bytes) {
  const raw = bytes.toString("latin1").replace(/#([0-9a-fA-F]{2})/g, (_m, h) => String.fromCharCode(parseInt(h, 16)));
  if (/\/(?:DocMDP|FieldMDP)(?=[\x00\s/<([\]{})%]|$)/i.test(raw)) {
    return { signed: true, hasUsageRights: false };
  }
  const byteRangeMatches = [...raw.matchAll(/\/ByteRange(?=[\x00\s/<([\]{})%]|$)/g)];
  if (!byteRangeMatches.length) {
    return { signed: false, hasUsageRights: false };
  }
  const MAX_OBJ_SPAN = 128 * 1024;
  for (const match of byteRangeMatches) {
    const pos = match.index ?? 0;
    const beforeStart = Math.max(0, pos - MAX_OBJ_SPAN);
    const before = raw.slice(beforeStart, pos);
    const objHeaders = [...before.matchAll(/(?:^|[\x00\s\]>)])\d+\s+\d+\s+obj(?=[\x00\s/<([\]{})%]|$)/g)];
    if (!objHeaders.length) return { signed: true, hasUsageRights: false };
    const lastHeader = objHeaders.at(-1);
    const objBodyStart = beforeStart + (lastHeader.index ?? 0) + lastHeader[0].length;
    if (/(?:^|[\x00\s\]>)])endobj(?=[\x00\s/<([\]{})%]|$)/.test(raw.slice(objBodyStart, pos))) {
      return { signed: true, hasUsageRights: false };
    }
    const afterEnd = Math.min(raw.length, pos + MAX_OBJ_SPAN);
    const endMatch = /(?:^|[\x00\s\]>)])endobj(?=[\x00\s/<([\]{})%]|$)/.exec(raw.slice(pos, afterEnd));
    if (!endMatch) return { signed: true, hasUsageRights: false };
    const objBody = stripPdfStringsAndComments(raw.slice(objBodyStart, pos + endMatch.index));
    if (!/\/TransformMethod\s*\/UR3?(?=[\x00\s/<([\]{})%]|$)/.test(objBody) ||
        /\/(?:DocMDP|FieldMDP)(?=[\x00\s/<([\]{})%]|$)/.test(objBody)) {
      return { signed: true, hasUsageRights: false };
    }
  }
  return { signed: false, hasUsageRights: true };
}

async function classifyFillInput(doc, bytes) {
  const info = (await doc.getMetadata())?.info ?? {};
  if (info.EncryptFilterName) {
    throw new FormError("Use an unlocked standard PDF.");
  }
  if (info.IsXFAPresent && !info.IsAcroFormPresent) {
    throw new FormError("This PDF uses dynamic XFA without standard form fields and cannot be filled directly.");
  }
  const fieldGroups = fieldGroupsOf(await doc.getFieldObjects());
  const sigInfo = inspectByteRangeUsageRights(bytes);
  const hasSignedField = fieldGroups.some(group => Array.isArray(group) && group.some(field => field.type === "signature" && Boolean(field.value)));
  if (Boolean((await doc.getSignatures())?.length) || sigInfo.signed || hasSignedField) {
    throw new FormError("Use an unsigned, unlocked standard PDF.");
  }
  if ((await doc.getAttachments())?.size) {
    throw new FormError("Choose a PDF without embedded files.");
  }
  const openAction = await doc.getOpenAction();
  const opensAtPage = openActionHasDest(openAction);
  if (openAction && !opensAtPage) {
    throw new FormError("This PDF contains active or unsupported content. Request a passive copy.");
  }
  const keys = jsActionKeys(await doc.getJSActions());
  const hasOnlyAdobeVersionCheckJs = keys.length > 0 && keys.every(key => /^!ADBE::\d{4}_VersChk/i.test(key));
  if (keys.length > 0 && !hasOnlyAdobeVersionCheckJs) {
    throw new FormError("This PDF contains active or unsupported content. Request a passive copy.");
  }
  if (fieldGroups.some(group => Array.isArray(group) && group.some(field => field.actions))) {
    throw new FormError("This PDF contains active or unsupported content. Request a passive copy.");
  }
  const needsSanitize = Boolean(info.IsXFAPresent || sigInfo.hasUsageRights || hasOnlyAdobeVersionCheckJs || opensAtPage);
  if (!needsSanitize && !safeNoteContent("pdf", bytes)) {
    throw new FormError("This PDF contains active or unsupported content. Request a passive copy.");
  }
  return { needsSanitize };
}

function resolveFieldEdits(entries, value) {
  if (!entries.length) throw new FormError("Unknown field. Inspect the form and use the exact field name.");
  const type = fieldType(entries[0].widget);
  if (entries.some(({ widget: a }) => !editable(a) || fieldType(a) !== type)) throw new FormError("This field is read-only or unsupported.");
  if (type === "radio" && !entries.some(({ widget: a }) => a.buttonValue === value)) throw new FormError("Invalid radio option.");
  if (type === "checkbox" && value !== "Off" && !entries.some(({ widget: a }) => a.exportValue === value)) {
    throw new FormError("Use the checkbox export value or Off.");
  }
  return entries.map(({ widget: a, pageNumber, widgetIndex }) => {
    let stored = value;
    if (type === "text") {
      if (a.maxLen && value.length > a.maxLen) throw new FormError("Text exceeds the field's maximum length.");
      if (!a.multiLine && /[\r\n]/.test(value)) throw new FormError("This field accepts one line of text.");
    } else if (type === "checkbox") {
      stored = value !== "Off" && value === a.exportValue;
    } else if (type === "radio") {
      stored = value === a.buttonValue;
    } else if (!a.options.some(option => option.exportValue === value)) {
      throw new FormError("Invalid selection. Use the exact choice export value.");
    }
    return { widget: a, pageNumber, widgetIndex, stored, expected: type === "checkbox" ? (stored ? value : "Off") : value };
  });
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

async function verifyCopy(bytes, pageCount, checks, requirePassive = false) {
  // Read back every edit. NeedAppearances can report hasAppearance even when
  // the viewer must supply the text glyphs itself.
  let viewerDependent = false;
  const task = loadOfflinePdf(new Uint8Array(bytes), requirePassive);
  try {
    const copy = await task.promise;
    if (copy.numPages !== pageCount) throw new FormError("The PDF page count changed.");
    if (requirePassive) {
      const info = (await copy.getMetadata())?.info ?? {};
      if (info.IsXFAPresent || info.EncryptFilterName || (await copy.getSignatures())?.length ||
          jsActionKeys(await copy.getJSActions()).length > 0 || await copy.getOpenAction() || (await copy.getAttachments())?.size ||
          fieldGroupsOf(await copy.getFieldObjects()).some(group => Array.isArray(group) && group.some(field => field.actions))) {
        throw new FormError("This PDF contains active or unsupported content. Request a passive copy.");
      }
    }
    for (const { number, view, rotate, expected, additions, existing } of checks) {
      const page = await copy.getPage(number);
      if (view && (!page.view.every((v, i) => Math.abs(v - view[i]) < 0.05) || page.rotate !== rotate)) {
        throw new FormError("This PDF form structure could not be preserved safely.");
      }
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

async function fill(doc, { fields = [], placements = [] }, needsSanitize = false) {
  if (!Array.isArray(fields) || !Array.isArray(placements) || fields.length + placements.length < 1 ||
      fields.length + placements.length > 500) throw new FormError("Supply between 1 and 500 field values or placements.");
  if (doc.numPages > MAX_PDF_PAGES_PER_CALL) throw new FormError("PDF forms are limited to 200 pages.");
  const byName = new Map();
  for (const item of fields) {
    if (typeof item?.name !== "string" || !item.name || byName.has(item.name) ||
        typeof item.value !== "string" || item.value.includes("\0") || item.value.length > 10_000) {
      throw new FormError("Use each field name once with a string value.");
    }
    byName.set(item.name, { value: item.value, entries: [] });
  }
  for (const entry of placements) {
    if (!Number.isInteger(entry?.page) || entry.page < 1 || entry.page > doc.numPages) throw new FormError("Invalid placement page.");
  }

  const pageViews = new Map();
  const pageData = new Map();
  for (let number = 1; number <= doc.numPages; number++) {
    if (!fields.length && !placements.some(entry => entry.page === number)) continue;
    const page = await doc.getPage(number);
    const annotations = await page.getAnnotations();
    pageViews.set(number, { view: page.view, rotate: page.rotate });
    let widgetIndex = 0;
    for (const a of annotations) {
      if (a.subtype !== "Widget") continue;
      const currentIdx = widgetIndex++;
      const field = byName.get(a.fieldName);
      if (!field) continue;
      field.entries.push({ widget: a, pageNumber: number, widgetIndex: currentIdx });
    }
    if (!needsSanitize) {
      pageData.set(number, { page, annotations });
    }
  }
  // A logical field (especially a radio group) can span multiple pages.
  const editsByPage = new Map();
  for (const field of byName.values()) {
    for (const edit of resolveFieldEdits(field.entries, field.value)) {
      let list = editsByPage.get(edit.pageNumber);
      if (!list) {
        list = [];
        editsByPage.set(edit.pageNumber, list);
      }
      list.push(edit);
    }
  }

  if (!needsSanitize) {
    const checks = [];
    for (let number = 1; number <= doc.numPages; number++) {
      const pageEdits = editsByPage.get(number) ?? [];
      const pagePlacements = [];
      for (const [index, entry] of placements.entries()) {
        if (entry.page === number) pagePlacements.push({ index, entry });
      }
      if (!pageEdits.length && !pagePlacements.length) continue;
      const { page, annotations } = pageData.get(number);
      const expected = [];
      for (const edit of pageEdits) {
        doc.annotationStorage.setValue(edit.widget.id, { value: edit.stored });
        expected.push({ id: edit.widget.id, value: edit.expected });
      }
      const additions = [];
      for (const { index, entry } of pagePlacements) {
        const note = placeText(doc, page, entry, index);
        if (annotations.some(a => a.subtype === "Widget" && !a.hidden && Util.intersect(note.rect, a.rect))) {
          throw new FormError("Placed text overlaps a form control. Use its exact field name or choose a blank area.");
        }
        additions.push(note);
      }
      checks.push({ number, expected, additions, existing: new Set(annotations.map(a => a.id)) });
    }
    const bytes = Buffer.from(await doc.saveDocument());
    if (bytes.length > MAX_PDF_EXTRACT_BYTES) throw new FormError("The filled PDF exceeds 20 MiB.");
    const viewerDependent = await verifyCopy(bytes, doc.numPages, checks, false);
    return { ok: true, sanitized: false, viewerDependent, base64: bytes.toString("base64") };
  }

  const base = Buffer.from(await doc.extractPages([{ document: null }]));
  if (!base.length || base.length > MAX_PDF_EXTRACT_BYTES) {
    throw new FormError("The filled PDF exceeds 20 MiB.");
  }
  const baseTask = loadOfflinePdf(new Uint8Array(base), true);
  try {
    const baseDoc = await baseTask.promise;
    if (baseDoc.numPages !== doc.numPages) {
      throw new FormError("The PDF page count changed.");
    }
    const checks = [];
    for (let number = 1; number <= baseDoc.numPages; number++) {
      const pageEdits = editsByPage.get(number) ?? [];
      const pagePlacements = [];
      for (const [index, entry] of placements.entries()) {
        if (entry.page === number) pagePlacements.push({ index, entry });
      }
      if (!pageEdits.length && !pagePlacements.length) continue;
      const page = await baseDoc.getPage(number);
      const annotations = await page.getAnnotations();
      const widgets = annotations.filter(a => a.subtype === "Widget");
      const expected = [];
      for (const edit of pageEdits) {
        const target = widgets[edit.widgetIndex];
        if (!target || fieldType(target) !== fieldType(edit.widget) ||
            !target.rect.every((v, i) => Math.abs(v - edit.widget.rect[i]) < 0.05)) {
          throw new FormError("This PDF form structure could not be preserved safely.");
        }
        baseDoc.annotationStorage.setValue(target.id, { value: edit.stored });
        expected.push({ id: target.id, value: edit.expected });
      }
      const additions = [];
      for (const { index, entry } of pagePlacements) {
        const note = placeText(baseDoc, page, entry, index);
        if (annotations.some(a => a.subtype === "Widget" && !a.hidden && Util.intersect(note.rect, a.rect))) {
          throw new FormError("Placed text overlaps a form control. Use its exact field name or choose a blank area.");
        }
        additions.push(note);
      }
      const dims = pageViews.get(number);
      checks.push({ number, view: dims?.view, rotate: dims?.rotate, expected, additions, existing: new Set(annotations.map(a => a.id)) });
    }
    const bytes = Buffer.from(await baseDoc.saveDocument());
    if (bytes.length > MAX_PDF_EXTRACT_BYTES) throw new FormError("The filled PDF exceeds 20 MiB.");
    if (bytes.includes("/ByteRange") || !passivePdfCopy(bytes, false)) {
      throw new FormError("This PDF contains active or unsupported content. Request a passive copy.");
    }
    const viewerDependent = await verifyCopy(bytes, doc.numPages, checks, true);
    return { ok: true, sanitized: true, viewerDependent, base64: bytes.toString("base64") };
  } finally {
    await baseTask.destroy();
  }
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
    if (msg.op === "inspect-pdf-form") return await inspect(doc, msg, bytes);
    if (copying) {
      const info = (await doc.getMetadata())?.info ?? {};
      if (info.EncryptFilterName || info.IsXFAPresent) {
        throw new FormError("Use an unlocked standard PDF without XFA.");
      }
      // An exact copy preserves signatures. Editing a signed document would invalidate them.
      const passive = passivePdfCopy(bytes, openActionHasDest(await doc.getOpenAction()));
      if (!passive || jsActionKeys(await doc.getJSActions()).length > 0 ||
          fieldGroupsOf(await doc.getFieldObjects()).some(group => Array.isArray(group) && group.some(field => field.actions))) {
        throw new FormError("This PDF contains active or unsupported content. Request a passive copy.");
      }
      if ((await doc.getAttachments())?.size) throw new FormError("Choose a PDF without embedded files.");
      await doc.getPage(1);
      return { ok: true, passive: true };
    }
    const { needsSanitize } = await classifyFillInput(doc, bytes);
    return await fill(doc, msg, needsSanitize);
  } catch (err) {
    if (!(err instanceof FormError) && err?.name !== "PasswordException") {
      console.error("[pdf-form] failed:", msg?.op ?? "unknown", err instanceof Error ? err.name : typeof err);
    }
    const error = err instanceof FormError ? err.message : err?.name === "PasswordException"
      ? "The PDF is password-protected." : copying ? "This PDF could not be verified." : "This PDF could not be processed. Check that it is a valid, supported form.";
    return { ok: false, error };
  } finally {
    await task?.destroy();
  }
}
