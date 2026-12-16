import assert from "node:assert/strict";
import { after, before, it, type TestContext } from "node:test";
import { getDocument, VerbosityLevel } from "pdfjs-dist/legacy/build/pdf.mjs";
import { buildSystemPrompt } from "../server/engine/prompt.ts";
import { RunSession } from "../server/engine/session.ts";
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
