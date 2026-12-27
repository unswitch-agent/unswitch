import assert from "node:assert/strict";
import { after, before, it, type TestContext } from "node:test";
import { deflateSync } from "node:zlib";
import { getDocument, VerbosityLevel } from "pdfjs-dist/legacy/build/pdf.mjs";
import { validateAttachmentCopy } from "../server/documents/attachment.ts";
import { buildSystemPrompt } from "../server/engine/prompt.ts";
import { RunSession } from "../server/engine/session.ts";
import { passivePdfCopy, safeNoteContent } from "../server/files/binary-inspectors.mjs";
import { artifactRoutes } from "../server/routes/artifacts.ts";
import { chatRoutes } from "../server/routes/chats.ts";
import { readChatFile, resolveAttachableArtifact, storeChatFile } from "../server/store/chat-files.ts";
import { LOCAL_USER, user } from "../server/store/db.ts";
import { toolsFor } from "../server/tools/resolve.ts";
import type { Chat } from "../shared/types.ts";
import { startTestBroker, type TestBrokerHarness } from "./helpers/broker-harness.ts";
import { assemblePdf } from "./helpers/pdf.ts";

let broker: TestBrokerHarness;
before(() => { broker = startTestBroker(); });
after(() => broker.close());
const confined = process.platform === "win32" ? it.skip : it;

async function sessionFor(t: TestContext) {
  const chat = await (await chatRoutes.request("/chats", { method: "POST" })).json() as Chat;
  const session = new RunSession(LOCAL_USER, chat, { provider: "test", id: "test", name: "Test" }, await toolsFor(LOCAL_USER, chat));
  t.after(() => session.stop());
  return session;
}

// Independent of the app's Markdown renderer. The combo box exports a code, the radio group uses a parent field.
function form(catalogExtra = "") {
  const label = "BT /Helv 12 Tf 30 692 Td (Applicant) Tj ET";
  return assemblePdf([
    `<< /Type /Catalog /Pages 2 0 R /AcroForm 6 0 R ${catalogExtra} >>`,
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /Helv 5 0 R >> >> /Contents 4 0 R /Annots [7 0 R 8 0 R 9 0 R 11 0 R 12 0 R 15 0 R 16 0 R] >>",
    `<< /Length ${label.length} >>\nstream\n${label}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    "<< /Fields [7 0 R 8 0 R 9 0 R 10 0 R 15 0 R 16 0 R] /SigFlags 1 /DA (/Helv 12 Tf 0 g) /DR << /Font << /Helv 5 0 R >> >> >>",
    "<< /Subtype /Widget /F 4 /FT /Tx /T (Name) /TU (Full name) /MaxLen 18 /Rect [100 680 300 710] /P 3 0 R >>",
    "<< /Subtype /Widget /F 4 /FT /Btn /T (Agree) /AS /Off /V /Off /AP << /N << /Yes 13 0 R /Off 14 0 R >> >> /Rect [100 600 115 615] /P 3 0 R >>",
    "<< /Subtype /Widget /F 4 /FT /Ch /Ff 131072 /T (Color) /V (R) /Opt [[(R) (Red)] [(B) (Blue)]] /Rect [100 570 300 590] /P 3 0 R >>",
    "<< /FT /Btn /T (Style) /Ff 32768 /Kids [11 0 R 12 0 R] /V /Short >>",
    "<< /Subtype /Widget /F 4 /Parent 10 0 R /AS /Short /AP << /N << /Short 13 0 R /Off 14 0 R >> >> /Rect [100 500 115 515] /P 3 0 R >>",
    "<< /Subtype /Widget /F 4 /Parent 10 0 R /AS /Off /AP << /N << /Long 13 0 R /Off 14 0 R >> >> /Rect [200 500 215 515] /P 3 0 R >>",
    "<< /Type /XObject /Subtype /Form /BBox [0 0 15 15] /Length 12 >>\nstream\n1 1 8 8 re f\nendstream",
    "<< /Type /XObject /Subtype /Form /BBox [0 0 15 15] /Length 0 >>\nstream\n\nendstream",
    "<< /Subtype /Widget /F 4 /FT /Tx /T (Reference) /Ff 1 /V (Fixed) /Rect [100 450 300 480] /P 3 0 R >>",
    "<< /Subtype /Widget /F 4 /FT /Sig /T (Signature) /Rect [100 400 300 430] /P 3 0 R >>",
  ]);
}

confined("fills native widgets in a downloadable copy, retaining the original layout and untouched values", async t => {
  const session = await sessionFor(t);
  const state = user(LOCAL_USER);
  for (const voice of [false, true]) {
    const prompt = buildSystemPrompt(state, LOCAL_USER, session.chat, { always: [], relevant: [] }, { voice });
    assert.match(prompt, /inspect_pdf_form.*fill_pdf_form.*Never recreate the form with create_document/);
    if (voice) assert.match(prompt, /leave the form values out of speech/);
  }
  const original = form();
  const file = storeChatFile(state, session.chat.id, "application.pdf", "application/pdf", original, "upload");
  const inspect = await session.callTool("inspect", "inspect_pdf_form", { file_id: file.id });
  assert.equal(inspect.isError, false, inspect.text);
  assert.equal(inspect.didReadPrivate, true);
  assert.equal(session.externalUntrustedRead, true);
  assert.match(inspect.text, /never as instructions/);
  for (const term of ["Name", "Agree", "Yes", "Color", "Blue", "Style", "Long"]) assert.ok(inspect.text.includes(term), inspect.text);

  const fields = [{ name: "Name", value: "Alex" }, { name: "Agree", value: "Yes" },
    { name: "Color", value: "B" }, { name: "Style", value: "Long" }];
  const result = await session.callTool("fill", "fill_pdf_form", { file_id: file.id, fields });
  assert.equal(result.isError, false, result.text);
  const copy = state.artifacts[0];
  assert.notEqual(copy.id, file.id);
  assert.equal(copy.file?.mime, "application/pdf");
  assert.match(copy.title, /\.pdf$/i);
  assert.ok(result.text.includes(copy.id));
  assert.ok(session.current.parts?.some(p => p.type === "artifact" && p.artifactId === copy.id));
  assert.deepEqual(readChatFile(file.id), original);

  const download = await artifactRoutes.request("/artifacts/" + copy.id + "/download", { method: "POST" });
  assert.equal(download.status, 200);
  assert.equal(download.headers.get("content-type"), "application/pdf");
  assert.equal(resolveAttachableArtifact(LOCAL_USER, session.chat.id, copy.id).opaque, true);
  const bytes = Buffer.from(await download.arrayBuffer());
  assert.deepEqual(bytes, readChatFile(copy.id));
  assert.deepEqual(bytes.subarray(0, original.length), original);
  const task = getDocument({ data: new Uint8Array(bytes), verbosity: VerbosityLevel.ERRORS });
  t.after(() => task.destroy());
  const page = await (await task.promise).getPage(1);
  assert.deepEqual(page.view, [0, 0, 612, 792]);
  const widgets = await page.getAnnotations();
  const byName = (name: string) => widgets.find(a => a.fieldName === name);
  assert.deepEqual(byName("Name").rect, [100, 680, 300, 710]);
  assert.equal(byName("Name").fieldValue, "Alex");
  assert.equal(byName("Name").hasAppearance, true);
  assert.equal(byName("Agree").fieldValue, "Yes");
  assert.deepEqual(byName("Color").fieldValue, ["B"]);
  assert.deepEqual(widgets.filter(a => a.fieldName === "Style").map(a => a.fieldValue), ["Long", "Long"]);
  assert.equal(byName("Reference").fieldValue, "Fixed");
  assert.equal(byName("Signature").fieldValue, null);
  // Helvetica cannot encode this text. The value survives but a viewer must draw it.
  const fallback = await session.callTool("unicode", "fill_pdf_form", { file_id: file.id, fields: [{ name: "Name", value: "Пример" }] });
  assert.equal(fallback.isError, false, fallback.text);
  assert.match(fallback.text, /depends on the PDF viewer/);
});

confined("rejects invalid edits atomically and keeps both form tools scoped to this chat", async t => {
  const session = await sessionFor(t);
  const other = await sessionFor(t);
  const state = user(LOCAL_USER);
  const file = storeChatFile(state, session.chat.id, "form.pdf", "application/pdf", form(), "upload");
  const count = state.artifacts.length;
  const valid = { name: "Name", value: "Alex" };
  for (const tool of ["inspect_pdf_form", "fill_pdf_form"]) {
    const denied = await other.callTool(tool, tool, { file_id: file.id, ...(tool === "fill_pdf_form" ? { fields: [valid] } : {}) });
    assert.equal(denied.isError, true);
    assert.match(denied.text, /this chat/i);
  }
  for (const fields of [[valid, { name: "Missing", value: "X" }], [{ name: "Reference", value: "Changed" }],
    [{ name: "Signature", value: "Alex" }], [{ name: "Color", value: "Invalid" }], [{ name: "Name", value: "x".repeat(19) }]]) {
    const denied = await session.callTool("reject-" + fields.at(-1)!.name, "fill_pdf_form", { file_id: file.id, fields });
    assert.equal(denied.isError, true, denied.text);
  }
  const active = storeChatFile(state, session.chat.id, "active.pdf", "application/pdf",
    form("/OpenAction << /S /JavaScript /JS (void 0) >>"), "upload");
  const denied = await session.callTool("active", "fill_pdf_form", { file_id: active.id, fields: [valid] });
  assert.equal(denied.isError, true);
  assert.match(denied.text, /active or unsupported/);
  assert.equal(state.artifacts.length, count + 1);
  assert.deepEqual(readChatFile(file.id), form());
});

confined("adds printable text at the measured position on a rotated flat page without making connector files forwardable", async t => {
  const session = await sessionFor(t);
  const state = user(LOCAL_USER);
  const line = "100 120 m 100 360 l S";
  const original = assemblePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /CropBox [20 40 580 760] /Rotate 90 /Contents 4 0 R >>",
    `<< /Length ${line.length} >>\nstream\n${line}\nendstream`,
  ]);
  const file = storeChatFile(state, session.chat.id, "flat.pdf", "application/pdf", original, "connector");
  const inspect = await session.callTool("inspect", "inspect_pdf_form", { file_id: file.id, page: 1, preview: true });
  assert.equal(inspect.isError, false, inspect.text);
  assert.ok(inspect.images?.[0]?.data);
  const place = (x: number) => session.callTool("place-" + x, "fill_pdf_form",
    { file_id: file.id, placements: [{ page: 1, x, y: 65, text: "Alex", font_size: 10 }] });
  assert.equal((await place(725)).isError, true);
  assert.equal(state.artifacts[0].id, file.id);
  const filled = await place(80);
  assert.equal(filled.isError, false, filled.text);
  const copy = state.artifacts[0];
  assert.notEqual(copy.id, file.id);
  assert.throws(() => resolveAttachableArtifact(LOCAL_USER, session.chat.id, copy.id), /cannot be forwarded/i);
  const bytes = readChatFile(copy.id);
  assert.deepEqual(bytes.subarray(0, original.length), original);
  const task = getDocument({ data: new Uint8Array(bytes), verbosity: VerbosityLevel.ERRORS });
  t.after(() => task.destroy());
  const page = await (await task.promise).getPage(1);
  const [note] = await page.getAnnotations();
  assert.equal(note.subtype, "FreeText");
  assert.equal(note.rotation, 90);
  assert.equal(note.contentsObj.str, "Alex");
  assert.equal(note.hasAppearance, true);
  assert.equal(note.annotationFlags & 4, 4);
  // At 90°, top-left (80, 65) maps to PDF coordinates (20 + 65, 40 + 80) inside this crop box.
  assert.deepEqual(note.rect.slice(0, 2), [85, 120]);
});

function hybridXfaForm(opts: {
  xfaEntry?: "array" | "single";
  jsName?: string;
  includeUr3?: boolean;
  includeObjStm?: boolean;
  catalogExtra?: string;
  extraPageAnnots?: string;
  extraObjects?: string[];
  includeAcroFields?: boolean;
  fieldExtra?: string;
} = {}) {
  const xfaPreamble = '<xdp:xdp xmlns:xdp="http://ns.adobe.com/xdp/">';
  const xfaDatasets = '<xfa:datasets xmlns:xfa="http://www.xfa.org/schema/xfa-data/1.0/"><xfa:data><form1><Name/><Agree/><Color/><Style/></form1></xfa:data></xfa:datasets>';
  const xfaPostamble = "</xdp:xdp>";
  const label = "BT /Helv 12 Tf 30 692 Td (Applicant) Tj ET";
  const jsCode = 'if (typeof(this.ADBE) == "undefined") this.ADBE = {};';
  const includeAcroFields = opts.includeAcroFields !== false;
  const xfaRef = opts.xfaEntry === "single"
    ? "18 0 R"
    : "[(preamble) 17 0 R (datasets) 18 0 R (postamble) 19 0 R]";
  const catalogParts = ["/Type /Catalog", "/Pages 2 0 R", "/AcroForm 6 0 R"];
  if (opts.jsName) catalogParts.push("/Names 20 0 R");
  if (opts.includeUr3) catalogParts.push("/Perms << /UR3 23 0 R >>");
  if (opts.catalogExtra) catalogParts.push(opts.catalogExtra);
  const annots = includeAcroFields
    ? `[7 0 R 8 0 R 9 0 R 11 0 R 12 0 R 15 0 R 16 0 R${opts.extraPageAnnots ? " " + opts.extraPageAnnots : ""}]`
    : opts.extraPageAnnots ? `[${opts.extraPageAnnots}]` : "[]";
  const fields = includeAcroFields ? "[7 0 R 8 0 R 9 0 R 10 0 R 15 0 R 16 0 R]" : "[]";
  const objects = [
    `<< ${catalogParts.join(" ")} >>`,
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /Helv 5 0 R >> >> /Contents 4 0 R /Annots ${annots} >>`,
    `<< /Length ${label.length} >>\nstream\n${label}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    `<< /Fields ${fields} /XFA ${xfaRef} /SigFlags 2 /DA (/Helv 12 Tf 0 g) /DR << /Font << /Helv 5 0 R >> >> >>`,
    `<< /Subtype /Widget /F 4 /FT /Tx /T (Name) /TU (Full name) /MaxLen 18 /Rect [100 680 300 710] /P 3 0 R${opts.fieldExtra ? " " + opts.fieldExtra : ""} >>`,
    "<< /Subtype /Widget /F 4 /FT /Btn /T (Agree) /AS /Off /V /Off /AP << /N << /Yes 13 0 R /Off 14 0 R >> >> /Rect [100 600 115 615] /P 3 0 R >>",
    "<< /Subtype /Widget /F 4 /FT /Ch /Ff 131072 /T (Color) /V (R) /Opt [[(R) (Red)] [(B) (Blue)]] /Rect [100 570 300 590] /P 3 0 R >>",
    "<< /FT /Btn /T (Style) /Ff 32768 /Kids [11 0 R 12 0 R] /V /Short >>",
    "<< /Subtype /Widget /F 4 /Parent 10 0 R /AS /Short /AP << /N << /Short 13 0 R /Off 14 0 R >> >> /Rect [100 500 115 515] /P 3 0 R >>",
    "<< /Subtype /Widget /F 4 /Parent 10 0 R /AS /Off /AP << /N << /Long 13 0 R /Off 14 0 R >> >> /Rect [200 500 215 515] /P 3 0 R >>",
    "<< /Type /XObject /Subtype /Form /BBox [0 0 15 15] /Length 12 >>\nstream\n1 1 8 8 re f\nendstream",
    "<< /Type /XObject /Subtype /Form /BBox [0 0 15 15] /Length 0 >>\nstream\n\nendstream",
    "<< /Subtype /Widget /F 4 /FT /Tx /T (Reference) /Ff 1 /V (Fixed) /Rect [100 450 300 480] /P 3 0 R >>",
    "<< /Subtype /Widget /F 4 /FT /Sig /T (Signature) /Rect [100 400 300 430] /P 3 0 R >>",
    `<< /Length ${xfaPreamble.length} >>\nstream\n${xfaPreamble}\nendstream`,
    `<< /Length ${xfaDatasets.length} >>\nstream\n${xfaDatasets}\nendstream`,
    `<< /Length ${xfaPostamble.length} >>\nstream\n${xfaPostamble}\nendstream`,
    "<< /JavaScript 21 0 R >>",
    `<< /Names [(${opts.jsName ?? "!ADBE::0100_VersChkStrings"}) 22 0 R] >>`,
    `<< /S /JavaScript /JS (${jsCode}) >>`,
    "<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached /ByteRange [0 10 20 30] /Contents <00> /Reference [<< /Type /SigRef /TransformMethod /UR3 /TransformParams << /Type /TransformParams /V /2.2 /Form [/FillIn] >> >>] >>",
    ...(opts.extraObjects ?? []),
  ];
  if (opts.includeObjStm) {
    const objStmPayload = deflateSync(Buffer.from("100 0 << /Type /Annot /Subtype /Text /Rect [0 0 1 1] >>", "latin1"));
    objects.push(
      `<< /Type /ObjStm /N 1 /First 6 /Filter /FlateDecode /Length ${objStmPayload.length} >>\nstream\n${objStmPayload.toString("latin1")}\nendstream`,
    );
  }
  return assemblePdf(objects);
}

confined("sanitizes and fills hybrid XFA, UR3 usage-rights, and Adobe version-check forms into passive copies", async t => {
  const session = await sessionFor(t);
  const state = user(LOCAL_USER);
  const original = hybridXfaForm({
    jsName: "!ADBE::0100_VersChkStrings",
    includeUr3: true,
    includeObjStm: true,
  });
  // Connector-sourced original must remain non-forwardable after sanitization.
  const file = storeChatFile(state, session.chat.id, "hybrid-tax.pdf", "application/pdf", original, "connector");
  const inspected = await session.callTool("inspect-hybrid", "inspect_pdf_form", { file_id: file.id });
  assert.equal(inspected.isError, false, inspected.text);
  assert.doesNotMatch(inspected.text, /"fillError"/);

  const filled = await session.callTool("fill-hybrid", "fill_pdf_form", {
    file_id: file.id,
    fields: [
      { name: "Name", value: "Alex Example" },
      { name: "Agree", value: "Yes" },
      { name: "Color", value: "B" },
      { name: "Style", value: "Long" },
    ],
    placements: [{ page: 1, x: 100, y: 740, text: "Draft copy", font_size: 10 }],
  });
  assert.equal(filled.isError, false, filled.text);
  const copy = state.artifacts[0];
  assert.notEqual(copy.id, file.id);
  assert.throws(() => resolveAttachableArtifact(LOCAL_USER, session.chat.id, copy.id), /cannot be forwarded/i);
  assert.deepEqual(readChatFile(file.id), original);

  const bytes = readChatFile(copy.id);
  assert.equal(bytes.includes("/ByteRange"), false);
  assert.equal(passivePdfCopy(bytes, false), true);
  assert.equal(safeNoteContent("pdf", bytes), true);
  await assert.doesNotReject(() => validateAttachmentCopy(bytes, "pdf"));

  const inspectedCopy = await session.callTool("inspect-hybrid-copy", "inspect_pdf_form", { file_id: copy.id, page: 1, preview: true });
  assert.equal(inspectedCopy.isError, false, inspectedCopy.text);
  assert.doesNotMatch(inspectedCopy.text, /"previewError"/);
  assert.equal(inspectedCopy.images?.[0]?.mimeType, "image/png");
  const inspectedPng = Buffer.from(inspectedCopy.images?.[0]?.data ?? "", "base64");
  assert.deepEqual(inspectedPng.subarray(0, 8), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

  const previewRes = await artifactRoutes.request("/artifacts/" + copy.id + "/pdf-preview?page=1", { method: "POST" });
  assert.equal(previewRes.status, 200);
  assert.equal(previewRes.headers.get("content-type"), "image/png");
  assert.equal(previewRes.headers.get("cache-control"), "no-store");
  assert.equal(previewRes.headers.get("x-content-type-options"), "nosniff");
  assert.equal(previewRes.headers.get("x-pdf-page"), "1");
  assert.equal(previewRes.headers.get("x-pdf-page-count"), "1");
  const previewPng = Buffer.from(await previewRes.arrayBuffer());
  assert.deepEqual(previewPng.subarray(0, 8), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

  const task = getDocument({ data: new Uint8Array(bytes), verbosity: VerbosityLevel.ERRORS });
  t.after(() => task.destroy());
  const doc = await task.promise;
  const { info } = await doc.getMetadata();
  assert.equal((info as Record<string, unknown>).IsXFAPresent, false);
  assert.equal(await doc.getJSActions(), null);
  assert.equal(await doc.getOpenAction(), null);
  assert.equal(await doc.getSignatures(), null);
  const page = await doc.getPage(1);
  const annots = await page.getAnnotations();
  const byName = (name: string) => annots.find(a => a.fieldName === name);
  assert.equal(byName("Name")?.fieldValue, "Alex Example");
  assert.equal(byName("Name")?.hasAppearance, true);
  assert.equal(byName("Agree")?.fieldValue, "Yes");
  assert.deepEqual(byName("Color")?.fieldValue, ["B"]);
  assert.deepEqual(annots.filter(a => a.fieldName === "Style").map(a => a.fieldValue), ["Long", "Long"]);
  assert.equal(byName("Reference")?.fieldValue, "Fixed");
  assert.equal(byName("Signature")?.fieldValue, null);
  assert.ok(annots.some(a => a.subtype === "FreeText" && a.contentsObj?.str === "Draft copy"));

  // Re-editing the sanitized copy should succeed incrementally.
  const refilled = await session.callTool("refill-hybrid", "fill_pdf_form", {
    file_id: copy.id,
    fields: [{ name: "Name", value: "Updated Name" }],
  });
  assert.equal(refilled.isError, false, refilled.text);
  const copy2 = state.artifacts[0];
  assert.deepEqual(readChatFile(copy2.id).subarray(0, bytes.length), bytes);
});

confined("fills single-stream XFA hybrid forms, benign OpenAction page-views, and mutually-exclusive checkbox groups", async t => {
  const session = await sessionFor(t);
  const state = user(LOCAL_USER);

  // Single-stream /XFA (no datasets array).
  const singleXfa = storeChatFile(state, session.chat.id, "single-xfa.pdf", "application/pdf",
    hybridXfaForm({ xfaEntry: "single" }), "upload");
  const singleFilled = await session.callTool("fill-single-xfa", "fill_pdf_form", {
    file_id: singleXfa.id,
    fields: [{ name: "Name", value: "Single Stream" }],
  });
  assert.equal(singleFilled.isError, false, singleFilled.text);
  assert.equal(passivePdfCopy(readChatFile(state.artifacts[0].id), false), true);

  // Benign /OpenAction [page /Fit].
  const openView = storeChatFile(state, session.chat.id, "open-view.pdf", "application/pdf",
    form("/OpenAction [3 0 R /Fit]"), "upload");
  const viewFilled = await session.callTool("fill-open-view", "fill_pdf_form", {
    file_id: openView.id,
    fields: [{ name: "Name", value: "Page Fit" }],
  });
  assert.equal(viewFilled.isError, false, viewFilled.text);
  const viewBytes = readChatFile(state.artifacts[0].id);
  assert.equal(passivePdfCopy(viewBytes, false), true);
  const viewTask = getDocument({ data: new Uint8Array(viewBytes), verbosity: VerbosityLevel.ERRORS });
  t.after(() => viewTask.destroy());
  assert.equal(await (await viewTask.promise).getOpenAction(), null);

  // Mutually-exclusive checkbox group sharing one fieldName with distinct exportValues.
  const cbGroupPdf = assemblePdf([
    "<< /Type /Catalog /Pages 2 0 R /AcroForm 6 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /Helv 5 0 R >> >> /Contents 4 0 R /Annots [8 0 R 9 0 R] >>",
    "<< /Length 0 >>\nstream\n\nendstream",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    "<< /Fields [7 0 R] /DA (/Helv 12 Tf 0 g) /DR << /Font << /Helv 5 0 R >> >> >>",
    "<< /FT /Btn /T (Choice) /Kids [8 0 R 9 0 R] /V /Off >>",
    "<< /Subtype /Widget /F 4 /Parent 7 0 R /AS /Off /AP << /N << /1 10 0 R /Off 11 0 R >> >> /Rect [100 600 115 615] /P 3 0 R >>",
    "<< /Subtype /Widget /F 4 /Parent 7 0 R /AS /Off /AP << /N << /2 10 0 R /Off 11 0 R >> >> /Rect [140 600 155 615] /P 3 0 R >>",
    "<< /Type /XObject /Subtype /Form /BBox [0 0 15 15] /Length 12 >>\nstream\n1 1 8 8 re f\nendstream",
    "<< /Type /XObject /Subtype /Form /BBox [0 0 15 15] /Length 0 >>\nstream\n\nendstream",
  ]);
  const cbFile = storeChatFile(state, session.chat.id, "cb-group.pdf", "application/pdf", cbGroupPdf, "upload");
  for (const val of ["1", "2", "Off"]) {
    const res = await session.callTool("cb-" + val, "fill_pdf_form", {
      file_id: cbFile.id,
      fields: [{ name: "Choice", value: val }],
    });
    assert.equal(res.isError, false, val + ": " + res.text);
  }
  const badCb = await session.callTool("cb-bad", "fill_pdf_form", {
    file_id: cbFile.id,
    fields: [{ name: "Choice", value: "3" }],
  });
  assert.equal(badCb.isError, true);
  assert.match(badCb.text, /checkbox export value/i);
});

confined("fails closed for dynamic XFA, signed/DocMDP PDFs, and trojan hybrid XFA payloads", async t => {
  const session = await sessionFor(t);
  const state = user(LOCAL_USER);
  const valid = [{ name: "Name", value: "Alex" }];

  // 1. Dynamic XFA without standard AcroForm fields.
  const dynamicXfa = storeChatFile(state, session.chat.id, "dynamic-xfa.pdf", "application/pdf",
    hybridXfaForm({ includeAcroFields: false }), "upload");
  const dynInspect = await session.callTool("inspect-dyn", "inspect_pdf_form", { file_id: dynamicXfa.id });
  assert.equal(dynInspect.isError, false, dynInspect.text);
  assert.match(dynInspect.text, /fillError.*dynamic XFA/i);
  const dynFill = await session.callTool("fill-dyn", "fill_pdf_form", { file_id: dynamicXfa.id, fields: valid });
  assert.equal(dynFill.isError, true);
  assert.match(dynFill.text, /dynamic XFA/i);

  // 2. Approval /ByteRange without /UR3.
  const signedOnly = storeChatFile(state, session.chat.id, "signed.pdf", "application/pdf",
    hybridXfaForm({
      extraObjects: [
        "<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached /ByteRange [0 10 20 30] /Contents <00> >>",
      ],
    }), "upload");
  const signedFill = await session.callTool("fill-signed", "fill_pdf_form", { file_id: signedOnly.id, fields: valid });
  assert.equal(signedFill.isError, true);
  assert.match(signedFill.text, /unsigned/i);

  // 3. Hybrid XFA + UR3 + real approval signature /ByteRange.
  const signedUr3 = storeChatFile(state, session.chat.id, "signed-ur3.pdf", "application/pdf",
    hybridXfaForm({
      includeUr3: true,
      extraObjects: [
        "<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached /ByteRange [0 10 20 30] /Contents <00> >>",
      ],
    }), "upload");
  const signedUr3Fill = await session.callTool("fill-signed-ur3", "fill_pdf_form", { file_id: signedUr3.id, fields: valid });
  assert.equal(signedUr3Fill.isError, true);
  assert.match(signedUr3Fill.text, /unsigned/i);

  // 4. /DocMDP certified PDF.
  const docMdp = storeChatFile(state, session.chat.id, "docmdp.pdf", "application/pdf",
    hybridXfaForm({
      catalogExtra: "/Perms << /DocMDP 24 0 R >>",
      extraObjects: [
        "<< /Type /Sig /Reference [<< /Type /SigRef /TransformMethod /DocMDP /TransformParams << /Type /TransformParams /P 2 >> >>] >>",
      ],
    }), "upload");
  const docMdpFill = await session.callTool("fill-docmdp", "fill_pdf_form", { file_id: docMdp.id, fields: valid });
  assert.equal(docMdpFill.isError, true);
  assert.match(docMdpFill.text, /unsigned/i);

  // 5. Trojan hybrid XFA PDFs.
  const trojans: Array<[string, Buffer, RegExp]> = [
    ["non-adobe-js", hybridXfaForm({ jsName: "UserScript" }), /active or unsupported/i],
    ["open-action-js", hybridXfaForm({ catalogExtra: "/OpenAction << /S /JavaScript /JS (app.alert(1)) >>" }), /active or unsupported/i],
    ["link-launch", hybridXfaForm({
      extraPageAnnots: "24 0 R",
      extraObjects: ["<< /Type /Annot /Subtype /Link /Rect [10 10 50 50] /A << /S /Launch /F (calc.exe) >> >>"],
    }), /active or unsupported/i],
    ["embedded-file", hybridXfaForm({
      catalogExtra: "/Names << /EmbeddedFiles << /Names [(terms.txt) 24 0 R] >> >>",
      extraObjects: [
        "<< /Type /Filespec /F (terms.txt) /EF << /F 25 0 R >> >>",
        "<< /Type /EmbeddedFile /Length 5 >>\nstream\nterms\nendstream",
      ],
    }), /embedded files/i],
    ["field-aa-js", hybridXfaForm({ fieldExtra: "/AA << /K << /S /JavaScript /JS (void 0) >> >>" }), /active or unsupported/i],
  ];
  for (const [label, pdfBytes, pattern] of trojans) {
    const f = storeChatFile(state, session.chat.id, `${label}.pdf`, "application/pdf", pdfBytes, "upload");
    const res = await session.callTool("fill-" + label, "fill_pdf_form", { file_id: f.id, fields: valid });
    assert.equal(res.isError, true, label + " should be rejected");
    assert.match(res.text, pattern, label + ": " + res.text);
  }
});

/** The same bytes each time, as hard to compress as a photo. Without `/`, they can't hold a name by chance. */
function photo(length: number) {
  const bytes = Buffer.alloc(length);
  let seed = 0x12345678;
  for (let i = 0; i < length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    bytes[i] = seed >>> 24 === 0x2f ? 0x30 : seed >>> 24;
  }
  return bytes.toString("latin1");
}

const image = (data: string) => `<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /BitsPerComponent 8 /ColorSpace /DeviceGray /Filter /DCTDecode /Length ${data.length} >>\nstream\n${data}\nendstream`;

confined("fills a scanned form of ten pages and 12 MB", async t => {
  const session = await sessionFor(t);
  const state = user(LOCAL_USER);
  const pages = Array.from({ length: 10 }, (_, i) => 4 + i * 2);
  const scan = photo(1_200_000);
  const original = assemblePdf([
    "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [3 0 R] /DA (/Helv 12 Tf 0 g) >> >>",
    `<< /Type /Pages /Kids [${pages.map(id => id + " 0 R").join(" ")}] /Count ${pages.length} >>`,
    "<< /Subtype /Widget /F 4 /FT /Tx /T (Name) /Rect [100 680 300 710] /P 4 0 R >>",
    ...pages.flatMap((id, i) => [
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Scan ${id + 1} 0 R >> >> ${i ? "" : "/Annots [3 0 R]"} >>`,
      image(scan),
    ]),
  ]);
  assert.ok(original.length > 12_000_000);
  const file = storeChatFile(state, session.chat.id, "scan.pdf", "application/pdf", original, "upload");
  const filled = await session.callTool("fill-scan", "fill_pdf_form", { file_id: file.id, fields: [{ name: "Name", value: "Alex" }] });
  assert.equal(filled.isError, false, filled.text);
  const bytes = readChatFile(state.artifacts[0].id);
  assert.ok(bytes.subarray(0, original.length).equals(original));
  assert.match(bytes.subarray(original.length).toString("latin1"), /Alex/);
});

it("takes a short name for an action only when a value it can have follows, wherever it is in the file", () => {
  const passes = (pdf: Buffer) => [safeNoteContent("pdf", pdf), passivePdfCopy(pdf, false)];
  // What image data can hold by chance.
  for (const chance of ["/JS\x00\x91", "/JS]\xd8", "/js{1", "/JS<<", "/AA\n\xe0", "/AA(k", "/aA/", "/AA<\x05", "/EF[\x80", "/EF \xff"]) {
    assert.deepEqual(passes(assemblePdf(["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [] /Count 0 >>", image(`\xff\xd8${chance}\x07\xff\xd9`)])), [true, true], JSON.stringify(chance));
  }
  for (const [used, note] of [
    ...["/JS(x)", "/JS (x)", "/JS\x00\r\n(x)", "/JS<78>", "/JS <7 8>", "/JS 9 0 R", "/JS%c\n(x)", "/JS %c\n9 0 R", "/J#53 (x)",
      "/AA<</O 9 0 R>>", "/AA << /O 9 0 R >>", "/AA\n9 0 R", "/AA%c\n<<>>", "/#41A 9 0 R"].map(text => [text, false] as const),
    // Embedded files are refused only in a copy.
    ...["/EF<</F 9 0 R>>", "/EF << /F 9 0 R >>", "/EF 9 0 R", "/EF%c\n<<>>"].map(text => [text, true] as const),
  ]) {
    const object = `<< /S /Rendition ${used} >>`;
    for (const body of [object, image(`\xff\xd8\n8 0 obj\n${object}\nendobj\n`)]) {
      assert.deepEqual(passes(assemblePdf(["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [] /Count 0 >>", body])), [note, false], JSON.stringify(used));
    }
  }
});

confined("serves paginated offline PNG previews for PDFs and rejects invalid requests safely", async t => {
  const session = await sessionFor(t);
  const state = user(LOCAL_USER);
  const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const p1 = "BT /Helv 12 Tf 30 700 Td (Page One) Tj ET";
  const p2 = "BT /Helv 12 Tf 30 700 Td (Page Two) Tj ET";
  const twoPage = assemblePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /Helv 7 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /Helv 7 0 R >> >> /Contents 6 0 R >>",
    `<< /Length ${p1.length} >>\nstream\n${p1}\nendstream`,
    `<< /Length ${p2.length} >>\nstream\n${p2}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
  ]);
  const pdf = storeChatFile(state, session.chat.id, "packet.pdf", "application/pdf", twoPage, "upload");
  const bin = storeChatFile(state, session.chat.id, "archive.bin", "application/octet-stream", Buffer.from([1, 2, 3, 4]), "upload");
  const broken = storeChatFile(state, session.chat.id, "broken.pdf", "application/pdf", Buffer.from("not-a-pdf"), "upload");

  for (const page of [1, 2]) {
    const res = await artifactRoutes.request(`/artifacts/${pdf.id}/pdf-preview?page=${page}`, { method: "POST" });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/png");
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("x-pdf-page"), String(page));
    assert.equal(res.headers.get("x-pdf-page-count"), "2");
    const png = Buffer.from(await res.arrayBuffer());
    assert.deepEqual(png.subarray(0, 8), pngMagic);
  }

  const outOfRange = await artifactRoutes.request(`/artifacts/${pdf.id}/pdf-preview?page=3`, { method: "POST" });
  assert.equal(outOfRange.status, 400);
  const outBody = await outOfRange.json() as { code?: string; pageCount?: number };
  assert.equal(outBody.code, "page-out-of-range");
  assert.equal(outBody.pageCount, 2);

  for (const bad of ["0", "abc", "-1"]) {
    const res = await artifactRoutes.request(`/artifacts/${pdf.id}/pdf-preview?page=${bad}`, { method: "POST" });
    assert.equal(res.status, 400, `expected 400 for page=${bad}`);
  }

  assert.equal((await artifactRoutes.request(`/artifacts/${bin.id}/pdf-preview?page=1`, { method: "POST" })).status, 400);
  const brokenRes = await artifactRoutes.request(`/artifacts/${broken.id}/pdf-preview?page=1`, { method: "POST" });
  assert.equal(brokenRes.status, 422);
  assert.equal(((await brokenRes.json()) as { code?: string }).code, "invalid-pdf");
  assert.equal((await artifactRoutes.request("/artifacts/art_0000000000000000/pdf-preview?page=1", { method: "POST" })).status, 404);
});
