import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, it, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import JSZip from "jszip";
import type { Artifact, Chat } from "../shared/types.ts";
import { OFFICE_MIME, type OfficeSource, type OfficeFormat } from "../shared/office.ts";
import { PRESENTATION_THEME_IDS, compilePresentation } from "../shared/presentation.mjs";
import { presentationToMarkdown } from "../shared/presentation/markdown.mjs";
import { RunSession } from "../server/engine/session.ts";
import { artifactRoutes } from "../server/routes/artifacts.ts";
import { chatRoutes } from "../server/routes/chats.ts";
import { projectRoutes } from "../server/routes/projects.ts";
import { chatFile, readChatFile, removeChatFile, resolveAttachableArtifact, storeChatFile, writeRestoredChatFile } from "../server/store/chat-files.ts";
import { attachmentText } from "../server/documents/attachment.ts";
import { LOCAL_USER, user } from "../server/store/db.ts";
import { toolsFor } from "../server/tools/resolve.ts";
import { addVerifiedFolder, patchFolder, removeFolder } from "../server/files/grants.ts";
import { _setSandboxStatusForTest, probeSandbox, resetFileHelper, sandboxStatus } from "../server/files/sandbox/index.ts";
import { startTestBroker, type TestBrokerHarness } from "./helpers/broker-harness.ts";
import { assemblePdf } from "./helpers/pdf.ts";

process.env.NODE_ENV = "test";

let harness: TestBrokerHarness;
before(() => { harness = startTestBroker(); });
after(() => { harness?.close(); });

// Native Windows uses the supported Linux runtime through WSL. The native host must refuse a worker.
const confinedOffice = process.platform === "win32" ? it.skip : it;
it("renders portable Office bytes and refuses an unconfined native Windows worker", async () => {
  const { renderOffice } = await import("../server/documents/renderer.mjs");
  for (const [format, source] of [
    ["docx", { kind: "document", title: "Word", markdown: "Hello" }],
    ["pdf", { kind: "document", title: "PDF", markdown: "Hello" }],
    ["xlsx", { kind: "spreadsheet", title: "Sheet", columns: ["Value"], rows: [["1"]] }],
    ["pptx", { kind: "presentation", title: "Slides", slides: [{ title: "One", bullets: ["Example"] }] }],
  ] as [OfficeFormat, OfficeSource][]) {
    const bytes = await renderOffice(source, format);
    assert.equal(bytes.subarray(0, 2).toString(), format === "pdf" ? "%P" : "PK");
  }
  if (process.platform === "win32") {
    const host = await import("../server/documents/render.ts");
    await assert.rejects(host.renderOffice({ kind: "document", title: "Example", markdown: "Hello" }, "docx"), /sandbox|isolat|WSL|unavailable/i);
  }
});

confinedOffice("cancels an in-flight Office export and releases its worker slot", async () => {
  const { renderOffice } = await import("../server/documents/render.ts");
  const source = { kind: "document" as const, title: "Fixture", markdown: "One paragraph." };
  const controller = new AbortController();
  const pending = renderOffice(source, "docx", controller.signal);
  controller.abort();
  await assert.rejects(pending, /cancelled/);
  assert.ok((await renderOffice(source, "docx")).length);
});

const model = { provider: "test", id: "test", name: "Test" };
const markdown = "# Reunião\n\nA **ação** acordada.\n\n| Item | Data |\n|---|---|\n| Revisão | Hoje |";
const samples = {
  docx: { tool: "create_document", args: { title: "Reunião.docx", markdown } },
  pdf: { tool: "create_document", args: { title: "Reunião", markdown, format: "pdf" } },
  xlsx: { tool: "create_spreadsheet", args: { title: "Contas", columns: ["Nome", "Total"], rows: [["0014", "-12.50"], ["=1+2", "0"]] } },
  pptx: { tool: "create_presentation", args: { title: "Plano", slides: [{ title: "Introdução", bullets: ["Revisão"] }, { title: "Next", bullets: ["Launch"] }] } },
};
async function newChat() {
  return await (await chatRoutes.request("/chats", { method: "POST" })).json() as Chat;
}
async function create(s: RunSession, format: OfficeFormat) {
  const { tool, args } = samples[format];
  const result = await s.callTool(format, tool, args);
  assert.equal(result.isError, false, result.text);
  const file = user(LOCAL_USER).artifacts[0];
  assert.ok(result.text.includes(file.id));
  assert.ok(s.current.parts?.some(p => p.type === "artifact" && p.artifactId === file.id));
  return file;
}
const download = (id: string, fmt = "") => artifactRoutes.request("/artifacts/" + id + "/download" + (fmt ? "?format=" + fmt : ""), { method: "POST" });
async function member(zip: JSZip, path: string) { return zip.file(path)!.async("string"); }

confinedOffice("keeps a generated file after chat deletion and removes it as soon as its project is deleted", async () => {
  for (const chatFirst of [true, false]) {
    const post = (body: object) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const project = await (await projectRoutes.request("/projects", post({ name: "Documents" }))).json() as { id: string };
    const chat = await (await chatRoutes.request("/chats", post({ projectId: project.id }))).json() as Chat;
    const s = new RunSession(LOCAL_USER, chat, model, await toolsFor(LOCAL_USER, chat));
    const file = await create(s, "docx");
    const dropChat = () => chatRoutes.request("/chats/" + chat.id, { method: "DELETE" });
    const dropProject = () => projectRoutes.request("/projects/" + project.id, { method: "DELETE" });
    await (chatFirst ? dropChat() : dropProject());
    assert.equal((await download(file.id)).status, chatFirst ? 200 : 404);
    await (chatFirst ? dropProject() : dropChat());
    assert.equal((await download(file.id)).status, 404);
    assert.throws(() => readChatFile(file.id));
  }
});

confinedOffice("creates and downloads all four native formats without a plugin, app account, or shared folder", async () => {
  const chat = await newChat();
  const tools = await toolsFor(LOCAL_USER, chat);
  const s = new RunSession(LOCAL_USER, chat, model, tools);
  for (const format of Object.keys(samples) as OfficeFormat[]) {
    assert.ok(tools.some(t => t.name === samples[format].tool));
    const file = await create(s, format);
    assert.ok(file.title.endsWith("." + format));
    assert.equal(file.file?.mime, OFFICE_MIME[format]);
    assert.equal(chatFile(LOCAL_USER, chat.id, file.id), file);
    const response = await download(file.id);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Content-Type"), OFFICE_MIME[format]);
    assert.ok(response.headers.get("content-disposition")?.includes(encodeURIComponent(file.title)));
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.deepEqual(bytes, readChatFile(file.id));
    if (format === "pdf") {
      assert.match(bytes.subarray(0, 8).toString(), /^%PDF-/);
      assert.ok(bytes.toString("latin1").includes("%%EOF"));
    } else {
      const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
      if (format === "docx") {
        const xml = await member(zip, "word/document.xml");
        assert.match(xml, /Revisão/);
        assert.match(xml, /<w:tbl>/);
        assert.match(xml, /<w:b[\s/]/);
      } else if (format === "pptx") {
        assert.match(await member(zip, "ppt/slides/slide1.xml"), /Introdução/);
        assert.match(await member(zip, "ppt/slides/slide2.xml"), /Launch/);
      } else {
        const sheet = await member(zip, "xl/worksheets/sheet1.xml");
        assert.match(sheet, /<v>-12.5<\/v>/);
        assert.doesNotMatch(sheet, /<f[\s>]/);
        const strings = await member(zip, "xl/sharedStrings.xml");
        assert.match(strings, /0014/);
        assert.match(strings, /=1\+2/);
      }
    }
  }
  const doc = user(LOCAL_USER).artifacts.find(a => a.chatId === chat.id && a.title.endsWith(".docx"))!;
  assert.equal((await download(doc.id, "pdf")).status, 200);
  assert.equal((await download(doc.id, "xlsx")).status, 400);
  assert.throws(() => chatFile(LOCAL_USER, "different-chat", doc.id));
  await chatRoutes.request("/chats/" + chat.id, { method: "DELETE" });
  assert.equal((await download(doc.id)).status, 200);
  await artifactRoutes.request("/artifacts/" + doc.id, { method: "DELETE" });
  assert.equal((await download(doc.id)).status, 404);
  assert.throws(() => readChatFile(doc.id));
});

confinedOffice("fills 383 rows of live Excel calculations and keeps formulas visible on download and readback", async () => {
  const chat = await newChat();
  const s = new RunSession(LOCAL_USER, chat, model, await toolsFor(LOCAL_USER, chat));
  const result = await s.callTool("sheet", "create_spreadsheet", {
    title: "Test results",
    columns: ["Item", "Start", "Cost", "Units", "End", "Price", "Change", "Rate", "Monthly"],
    rows: Array.from({ length: 383 }, (_, i) => [String(i), "2026-01-01", "10", "4", i ? "2026-01-11" : "2026-01-01", "12"]),
    formulas: [
      { range: "G", formula: "=F{row}*D{row}-C{row}*D{row}" },
      { range: "H2:H384", formula: "=IFERROR(F{row}/C{row}-1,0)" },
      { range: "I", formula: "IF(E{row}=B{row},H{row},H{row}*30/ABS(E{row}-B{row}))" },
    ],
    formats: [
      { column: "B", format: "date" }, { column: "E", format: "date" }, { column: "G", format: "usd" },
      { column: "H", format: "percent" }, { column: "I", format: "percent" },
    ],
  });
  assert.equal(result.isError, false, result.text);
  assert.match(result.text, /Excel will calculate/);
  const file = user(LOCAL_USER).artifacts[0];
  assert.equal(file.rows?.[0][6], "=F2*D2-C2*D2");
  assert.equal(file.rows?.[382][8], "=IF(E384=B384,H384,H384*30/ABS(E384-B384))");
  assert.equal("formulas" in file, false);
  const bytes = Buffer.from(await (await download(file.id)).arrayBuffer());
  const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
  const sheet = await member(zip, "xl/worksheets/sheet1.xml");
  assert.equal(sheet.match(/<f>/g)?.length, 383 * 3);
  assert.match(sheet, /<c r="B2" s="\d+"><v>46023<\/v>/);
  assert.match(sheet, /<c r="G2" s="\d+"><f>F2\*D2-C2\*D2<\/f>/);
  assert.match(sheet, /<c r="H384" s="\d+"><f>IFERROR\(F384\/C384-1,0\)<\/f>/);
  assert.match(sheet, /<c r="I384" s="\d+"><f>IF\(E384=B384,H384,H384\*30\/ABS\(E384-B384\)\)<\/f>/);
  assert.doesNotMatch(sheet, /_xludf|\{row\}/);
  assert.match(await member(zip, "xl/workbook.xml"), /<calcPr calcMode="auto" fullCalcOnLoad="1"/);
  const styles = await member(zip, "xl/styles.xml");
  assert.match(styles, /formatCode="yyyy-mm-dd"/);
  assert.match(styles, /numFmtId="10" applyNumberFormat="1"/);
  const text = await attachmentText({ name: file.title, mime: file.file?.mime }, bytes, {});
  assert.match(text, /=F2\*D2-C2\*D2\t=IFERROR\(F2\/C2-1,0\)/);
  const count = user(LOCAL_USER).artifacts.length;
  const rejected = await s.callTool("unsafe", "create_spreadsheet", {
    title: "Unsafe formula", columns: ["A"], rows: [[]], formulas: [{ range: "A2", formula: '=WEBSERVICE("https://example.test")' }],
  });
  assert.equal(rejected.isError, true);
  assert.match(rejected.text, /Formula in A2/);
  assert.equal(user(LOCAL_USER).artifacts.length, count);
});

confinedOffice("exports earlier previews on demand and reports generation errors without publishing a file", async () => {
  const chat = await newChat();
  const old: Artifact = { id: "art_legacy", chatId: chat.id, kind: "document", title: "Older draft", createdAt: 1, markdown };
  user(LOCAL_USER).artifacts.push(old);
  const zip = await JSZip.loadAsync(await (await download(old.id)).arrayBuffer());
  assert.match(await member(zip, "word/document.xml"), /Revisão/);
  const s = new RunSession(LOCAL_USER, chat, model, await toolsFor(LOCAL_USER, chat));
  const count = user(LOCAL_USER).artifacts.length;
  const result = await s.callTool("bad", "create_presentation", { title: "Empty", slides: [] });
  assert.equal(result.isError, true);
  assert.equal(user(LOCAL_USER).artifacts.length, count);
});

confinedOffice("saves the actual bytes to a reviewed shared path, preserving an existing file on retry", async () => {
  const dir = mkdtempSync(join(tmpdir(), "unswitch-office-destination-"));
  const previousEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "test";
  _setSandboxStatusForTest({ level: "os", engine: process.platform === "linux" ? "linux-bwrap" : "macos-seatbelt", detail: "Native file worker fixture" });
  try {
    const chat = await newChat();
    const state = user(LOCAL_USER);
    const enrolled = await harness.client.call<string>("permissions.folder", { path: dir, mode: "write" });
    addVerifiedFolder(LOCAL_USER, enrolled, "write");
    const specs = await toolsFor(LOCAL_USER, chat);
    const s = new RunSession(LOCAL_USER, chat, model, specs);
    const file = await create(s, "docx");
    const target = join(dir, "report.docx");
    const args = { path: target, file_id: file.id };
    for (const stale of [true, false]) {
      const pending = s.callTool(stale ? "stale" : "save", "files_save_artifact", args);
      const completed = pending.then(result => ({ result }));
      const deadline = Date.now() + 5000;
      while (!s.chat.waiting && Date.now() < deadline) {
        const early = await Promise.race([delay(10, null), completed]);
        if (early) assert.fail(early.result.text);
      }
      const card = s.current.parts?.find(p => p.type === "approval" && p.status === "pending");
      assert.ok(card?.type === "approval" && card.fields.some(f => f.value.endsWith("report.docx")));
      if (stale) {
        const id = state.folders.find(g => g.path === card.folderScope)!.id;
        patchFolder(LOCAL_USER, id, { mode: "read" });
        patchFolder(LOCAL_USER, id, { mode: "write" });
      }
      s.decide({ partId: card.id, decision: "approve", always: stale, via: "click" });
      const saved = await pending;
      assert.equal(saved.isError, stale, saved.text);
      if (stale) assert.ok(state.folders.every(g => g.writePolicy === "ask"));
    }
    assert.deepEqual(readFileSync(target), readChatFile(file.id));
    assert.equal((await s.callTool("repeat", "files_save_artifact", args)).isError, true);
    assert.equal((await s.callTool("format", "files_save_artifact", { ...args, path: join(dir, "report.xlsx") })).isError, true);
    assert.equal((await s.callTool("text", "files_write", { path: target, content: "Plain text" })).isError, true);
    const example = readFileSync(new URL("../skills/xlsx/SKILL.md", import.meta.url), "utf8").split("```json")[1].split("```")[0];
    const built = await s.callTool("budget", "create_spreadsheet", JSON.parse(example));
    assert.equal(built.isError, false, built.text);
    const workbook = state.artifacts[0];
    const destination = join(dir, "budget.xlsx");
    const pending = s.callTool("xlsx-save", "files_save_artifact", { file_id: workbook.id, path: destination });
    const deadline = Date.now() + 5000;
    while (!s.chat.waiting && Date.now() < deadline) await delay(10);
    const card = s.current.parts?.find(p => p.type === "approval" && p.status === "pending");
    assert.ok(card?.type === "approval" && card.fields.some(f => f.value.endsWith("budget.xlsx")));
    assert.deepEqual(readdirSync(dir), ["report.docx"]);
    s.decide({ partId: card.id, decision: "approve", always: false, via: "click" });
    const saved = await pending;
    assert.equal(saved.isError, false, saved.text);
    assert.deepEqual(readFileSync(destination), readChatFile(workbook.id));
    assert.ok(state.folders.every(g => g.writePolicy === "ask"));
    const sheet = await member(await JSZip.loadAsync(readFileSync(destination)), "xl/worksheets/sheet1.xml");
    assert.match(sheet, /<f>SUM\(B2:B4\)<\/f>/);
    assert.match(sheet, /<f>B4\/B5<\/f>/);
    state.folders.find(f => f.name === dir.split(/[\\/]/).at(-1))!.mode = "read";
    assert.equal((await s.callTool("readonly", "files_save_artifact", { ...args, path: join(dir, "second.docx") })).isError, true);
    assert.deepEqual(readdirSync(dir).sort(), ["budget.xlsx", "report.docx"]);
    assert.deepEqual(readFileSync(target), readChatFile(file.id));
  } finally {
    resetFileHelper();
    _setSandboxStatusForTest({ level: "blocked", engine: "none", detail: "Unverified" });
    if (previousEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previousEnv;
    rmSync(dir, { recursive: true, force: true });
  }
});

async function attachmentSaver(t: TestContext, writePolicy: "ask" | "never" = "ask") {
  const previous = sandboxStatus();
  const dir = mkdtempSync(join(tmpdir(), "unswitch-attachments-"));
  t.after(() => {
    resetFileHelper();
    _setSandboxStatusForTest(previous);
    rmSync(dir, { recursive: true, force: true });
  });
  const status = await probeSandbox();
  assert.equal(status.level, "os", status.detail);
  const root = await harness.client.call<string>("permissions.folder", { path: dir, mode: "write" });
  const grant = addVerifiedFolder(LOCAL_USER, root, "write", writePolicy).find(g => g.path === root)!;
  t.after(async () => {
    await harness.client.call("permissions.folder", { path: root, mode: null });
    removeFolder(LOCAL_USER, grant.id);
  });
  const chat = await newChat();
  const state = user(LOCAL_USER);
  const session = new RunSession(LOCAL_USER, chat, model, await toolsFor(LOCAL_USER, chat));
  t.after(() => session.stop());
  let sequence = 0;
  const save = (file: Artifact, name: string) => session.callTool("save-" + ++sequence, "files_save_artifact",
    { file_id: file.id, path: join(root, name) }, AbortSignal.timeout(15_000));
  return { root, grant, chat, state, session, save };
}

confinedOffice("saves an original email PDF by same-chat file_id with folder approval and rejects unsafe copies", async t => {
  const { root, grant, chat, state, session, save } = await attachmentSaver(t);
  // Mail downloads have no document preview or PDF form marker.
  const invoice = (number: number, catalogExtra = "", extraObjects: string[] = []) => {
    const text = `BT /F1 12 Tf 40 720 Td (Invoice ${number}) Tj ET`;
    return assemblePdf([
      `<< /Type /Catalog /Pages 2 0 R ${catalogExtra} >>`,
      "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
      `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
      ...extraObjects,
    ]);
  };
  const original = invoice(101);
  const email = storeChatFile(state, chat.id, "invoice.pdf", OFFICE_MIME.pdf, original, "connector");
  for (const changed of [false, true]) {
    const file = changed ? storeChatFile(state, chat.id, "changed.pdf", OFFICE_MIME.pdf, original, "connector") : email;
    const name = changed ? "changed-copy.pdf" : "invoice-copy.pdf";
    const pending = save(file, name);
    const completed = pending.then(result => ({ result }));
    while (!session.chat.waiting) {
      const early = await Promise.race([delay(10, null), completed]);
      if (early) assert.fail(early.result.text);
    }
    const card = session.current.parts?.find(p => p.type === "approval" && p.status === "pending");
    assert.ok(card?.type === "approval" && card.fields.some(f => f.value === file.title));
    assert.ok(card.fields.some(f => f.value === join(root, name)));
    assert.equal(existsSync(join(root, name)), false);
    if (changed) {
      removeChatFile(file.id);
      writeRestoredChatFile(file.id, invoice(102));
    }
    assert.equal(session.decide({ partId: card.id, decision: "approve", always: true, via: "voice" }), false);
    assert.ok(session.decide({ partId: card.id, decision: "approve", via: changed ? "click" : "voice" }));
    const saved = await pending;
    assert.equal(saved.isError, changed, saved.text);
  }
  assert.equal(grant.writePolicy, "ask");
  assert.deepEqual(readFileSync(join(root, "invoice-copy.pdf")), original);
  assert.throws(() => resolveAttachableArtifact(LOCAL_USER, chat.id, email.id), /cannot be forwarded/i);

  patchFolder(LOCAL_USER, grant.id, { writePolicy: "never" });
  // A PDF can request a page view on open without running an action.
  const view = invoice(103, "/OpenAction [3 0 R /Fit]");
  const upload = storeChatFile(state, chat.id, "upload.PDF", "application/octet-stream", view, "upload");
  const copied = await save(upload, "upload-copy.pdf");
  assert.equal(copied.isError, false, copied.text);
  assert.deepEqual(readFileSync(join(root, "upload-copy.pdf")), view);

  const unknown = storeChatFile(state, chat.id, "unknown.pdf", OFFICE_MIME.pdf, original, "connector");
  delete unknown.file!.source;
  const foreign = storeChatFile(state, (await newChat()).id, "other.pdf", OFFICE_MIME.pdf, original, "connector");
  const fake = storeChatFile(state, chat.id, "fake.pdf", OFFICE_MIME.pdf, Buffer.from("%PDF-1.4\nno document\n%%EOF\n"), "connector");
  const wrongMime = storeChatFile(state, chat.id, "plain.pdf", "text/plain", original, "connector");
  const active = storeChatFile(state, chat.id, "active.pdf", OFFICE_MIME.pdf,
    invoice(104, "/OpenAction << /S /JavaScript /JS (void 0) >>"), "connector");
  const embedded = storeChatFile(state, chat.id, "embedded.pdf", OFFICE_MIME.pdf,
    invoice(105, "/Names << /EmbeddedFiles << /Names [(terms.txt) 6 0 R] >> >>", [
      "<< /Type /Filespec /F (terms.txt) /EF << /F 7 0 R >> >>",
      "<< /Type /EmbeddedFile /Length 5 >>\nstream\nterms\nendstream",
    ]), "connector");
  for (const [file, name, reason] of [
    [upload, "invoice-copy.pdf", /already exists/i], [email, "wrong.docx", /\.pdf/i], [foreign, "foreign.pdf", /this chat/i],
    [unknown, "unknown.pdf", /file|PDF/i], [fake, "fake.pdf", /PDF/i], [wrongMime, "plain.pdf", /file|PDF/i],
    [active, "active.pdf", /PDF/i], [embedded, "embedded.pdf", /PDF/i],
  ] as const) {
    const refused = await save(file, name);
    assert.equal(refused.isError, true, name + " " + refused.text);
    assert.match(refused.text, reason);
  }
  assert.deepEqual(readdirSync(root).sort(), ["invoice-copy.pdf", "upload-copy.pdf"]);
  assert.deepEqual(readFileSync(join(root, "invoice-copy.pdf")), original);
});

confinedOffice("copies original image, text and Office attachments without conversion or extension changes", async t => {
  const { root, chat, state, save } = await attachmentSaver(t, "never");
  const { default: sharp } = await import("sharp");
  const { renderOffice } = await import("../server/documents/renderer.mjs");
  const image = sharp({ create: { width: 32, height: 16, channels: 3, background: "teal" } });
  const png = await image.clone().png().toBuffer();
  const jpeg = await image.clone().jpeg().toBuffer();
  const docx = await renderOffice({ kind: "document", title: "Letter", markdown: "Reunião" }, "docx");
  const xlsx = await renderOffice({ kind: "spreadsheet", title: "Ledger", columns: ["Value"], rows: [["12.50"]] }, "xlsx");
  const pptx = await renderOffice({ kind: "presentation", title: "Slides", slides: [{ title: "Summary", bullets: ["Example"] }] }, "pptx");
  const expected: string[] = [];
  for (const [name, mime, bytes] of [
    ["photo.jpg", "image/jpeg", jpeg], ["scan.jpeg", "image/jpeg", jpeg], ["chart.png", "image/png", png],
    ["notes.txt", "text/plain", Buffer.from("Reunião — ação\r\n")],
    ["ledger.csv", "text/csv", Buffer.from('Item,Value\r\n"Fee, annual",-12.50\r\nCredit,+9.25\r\n')],
    ["ledger.tsv", "text/tab-separated-values", Buffer.from("Item\tValue\nFee\t-9.25\nRefund\t+1.00\n")],
    ["letter.docx", OFFICE_MIME.docx, docx], ["ledger.xlsx", OFFICE_MIME.xlsx, xlsx], ["slides.pptx", OFFICE_MIME.pptx, pptx],
  ] as const) {
    for (const source of ["upload", "connector"] as const) {
      const file = storeChatFile(state, chat.id, name, mime, bytes, source);
      const destination = source + "-" + name;
      const result = await save(file, destination);
      assert.equal(result.isError, false, destination + " " + result.text);
      assert.deepEqual(readFileSync(join(root, destination)), bytes);
      expected.push(destination);
    }
  }

  const archive = await new JSZip().file("readme.txt", "fixture").generateAsync({ type: "nodebuffer" });
  const macro = await JSZip.loadAsync(docx);
  macro.file("word/vbaProject.bin", "fixture");
  const embedded = await JSZip.loadAsync(pptx);
  embedded.file("ppt/embeddings/report.xlsx", xlsx);
  for (const [name, mime, bytes, destination = name] of [
    ["changed.jpg", "image/jpeg", jpeg, "changed.png"], ["renamed.png", "image/png", jpeg],
    ["mismatch.png", "image/jpeg", png], ["truncated.jpg", "image/jpeg", jpeg.subarray(0, 32)],
    ["binary.txt", "text/plain", Buffer.from([0, 1, 2])], ["invalid.txt", "text/plain", Buffer.from([0xff, 0xfe])],
    ["formula.csv", "text/csv", Buffer.from('Item,Value\nFee,"=1+2"\n')],
    ["formula.tsv", "text/tab-separated-values", Buffer.from("Item\tValue\nFee\t+SUM(1,2)\n")],
    ["program.exe", "application/octet-stream", Buffer.from("MZ fixture")], ["archive.zip", "application/zip", archive],
    ["drawing.svg", "image/svg+xml", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')],
    ["macro.docm", "application/vnd.ms-word.document.macroEnabled.12", docx], ["fake.docx", OFFICE_MIME.docx, archive],
    ["hidden.docx", OFFICE_MIME.docx, await macro.generateAsync({ type: "nodebuffer" })],
    ["embedded.pptx", OFFICE_MIME.pptx, await embedded.generateAsync({ type: "nodebuffer" })],
    ["large.txt", "text/plain", Buffer.alloc(2 * 1024 ** 2 + 1, "x")],
    ["large.png", "image/png", Buffer.concat([png], 8 * 1024 ** 2 + 1)],
  ] as const) {
    const file = storeChatFile(state, chat.id, name, mime, bytes, "connector");
    const result = await save(file, destination);
    assert.equal(result.isError, true, name + " " + result.text);
    if (name === "large.txt") assert.match(result.text, /2 (?:MiB|MB)/);
    if (name === "large.png") assert.match(result.text, /8 (?:MiB|MB)/);
  }
  assert.deepEqual(readdirSync(root).sort(), expected.sort());
});

confinedOffice("creates themed, multi-layout presentations with charts, tables, metrics, timelines, quotes, and speaker notes", async () => {
  const chat = await newChat();
  const s = new RunSession(LOCAL_USER, chat, model, await toolsFor(LOCAL_USER, chat));
  const richArgs = {
    title: "Q4 Board Deck",
    theme: "midnight-executive",
    subtitle: "FY26 Operating Review & FY27 Plan",
    author: "Finance & Strategy",
    date: "Dec 2026",
    slides: [
      {
        layout: "title",
        kicker: "Board Briefing",
        title: "Q4 Board Deck",
        subtitle: "FY26 Operating Review & FY27 Plan",
        notes: "Opening speaker cue: highlight net dollar retention before moving to KPIs.",
      },
      {
        layout: "metrics",
        kicker: "Headline Results",
        title: "Enterprise expansion pushed ARR 38% above plan",
        metrics: [
          { value: "$42.6M", label: "Ending ARR", detail: "+38% YoY" },
          { value: "124%", label: "Net Retention", detail: "+6 pts vs Q3" },
          { value: "81%", label: "Gross Margin", detail: "Cloud optimization" },
        ],
        callout: { title: "Takeaway", text: "Multi-year commitments accounted for 64% of Q4 net-new ARR." },
      },
      {
        layout: "chart",
        kicker: "Quarterly Growth",
        title: "Net-new ARR accelerated every quarter in FY26",
        chart: {
          type: "bar",
          title: "Quarterly ARR ($M)",
          categories: ["Q1", "Q2", "Q3", "Q4"],
          series: [
            { name: "Enterprise", values: [18, 22, 27, 34] },
            { name: "Mid-Market", values: [6, 7, 8, 8.6] },
          ],
          unit: "$",
        },
        bullets: [
          "Enterprise momentum: 3 deals over $500k closed in December",
          "Low churn: Gross logo churn stayed below 4.2%",
        ],
      },
      {
        layout: "chart",
        title: "Pipeline velocity rose while sales cycle compressed",
        chart: {
          type: "line",
          categories: ["Jul", "Aug", "Sep", "Oct"],
          series: [{ name: "Win Rate (%)", values: [24, 27, 31, 35] }],
          unit: "%",
        },
      },
      {
        layout: "chart",
        title: "Regional revenue mix shifted toward North America and EMEA",
        chart: {
          type: "stacked-bar",
          categories: ["FY25", "FY26"],
          series: [
            { name: "NA", values: [58, 62] },
            { name: "EMEA", values: [27, 26] },
            { name: "APAC", values: [15, 12] },
          ],
        },
      },
      {
        layout: "chart",
        title: "Product tier contribution ranked by ARR",
        chart: {
          type: "horizontal-bar",
          categories: ["Enterprise", "Pro", "Starter"],
          series: [{ name: "ARR ($M)", values: [28, 11, 3.6] }],
          unit: "$",
        },
      },
      {
        layout: "two-column",
        title: "Strategic priorities balance reliability with AI workflow adoption",
        columns: [
          { heading: "FY26 Wins", bullets: ["Zero P1 incidents", "SOC 2 Type II renewed"] },
          { heading: "FY27 Bets", bullets: ["Automated onboarding", "Partner channel expansion"] },
        ],
      },
      {
        layout: "cards",
        title: "Three operating pillars anchor FY27 execution",
        columns: [
          { heading: "Expand Enterprise", body: "Deepen multi-department rollouts across Fortune 500 accounts." },
          { heading: "Shorten Time-to-Value", body: "Cut implementation from 21 days to under 5 days." },
          { heading: "Disciplined Margin", body: "Maintain 80%+ gross margin through inference caching." },
        ],
      },
      {
        layout: "table",
        title: "FY27 quarterly operating targets",
        table: {
          headers: ["Quarter", "Target ARR", "Gross Margin"],
          rows: [
            ["Q1 FY27", "$47.0M", "81%"],
            ["Q2 FY27", "$52.5M", "82%"],
          ],
        },
      },
      {
        layout: "timeline",
        title: "Rollout milestones span four quarters",
        steps: [
          { label: "Q1", title: "Self-Serve V2", detail: "Guided workspace import" },
          { label: "Q2", title: "EMEA Hub", detail: "Regional residency launch" },
          { label: "Q3", title: "Partner Portal", detail: "Certified SI program" },
        ],
      },
      {
        layout: "section",
        kicker: "Looking Ahead",
        title: "Customer Proof & Decisions",
        subtitle: "Key voice of customer and board approvals needed",
      },
      {
        layout: "quote",
        title: "Customer Validation",
        quote: {
          text: "Consolidating our reporting into one automated workflow saved every analyst six hours per week.",
          author: "Elena Vance",
          role: "VP Operations, Northstar Logistics",
        },
      },
      {
        layout: "closing",
        kicker: "Next Steps",
        title: "Approve FY27 operating budget and EMEA hiring plan",
        steps: [
          { title: "Approve $8.4M R&D envelope", detail: "Finance Committee · Dec 15" },
          { title: "Sign EMEA data-center lease", detail: "COO · Jan 10" },
        ],
      },
    ],
  };

  const result = await s.callTool("rich-pptx", "create_presentation", richArgs);
  assert.equal(result.isError, false, result.text);
  const artifact = user(LOCAL_USER).artifacts.find((a) => a.id && result.text.includes(a.id))!;
  assert.ok(artifact);
  assert.equal(artifact.presentation?.theme, "midnight-executive");
  assert.equal(artifact.slides?.length, 13);

  const bytes = readChatFile(artifact.id);
  const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
  const zipPaths = Object.keys(zip.files);
  assert.equal(
    zipPaths.some((p) => p.startsWith("ppt/embeddings/") && !p.endsWith("/")),
    false,
    "charts must be native vector shapes without embedded xlsx",
  );

  const themeXml = await member(zip, "ppt/theme/theme1.xml");
  assert.match(themeXml, /Georgia/);
  assert.match(themeXml, /Calibri/);

  const slide1Xml = await member(zip, "ppt/slides/slide1.xml");
  assert.match(slide1Xml, /17204E/);
  assert.match(slide1Xml, /FY26 Operating Review/);
  assert.match(slide1Xml, /Finance &amp; Strategy/);

  const notes1Xml = await member(zip, "ppt/notesSlides/notesSlide1.xml");
  assert.match(notes1Xml, /net dollar retention/);

  const slide2Xml = await member(zip, "ppt/slides/slide2.xml");
  assert.match(slide2Xml, /\$42\.6M/);

  const slide9Xml = await member(zip, "ppt/slides/slide9.xml");
  assert.match(slide9Xml, /\$47\.0M/);

  const md = presentationToMarkdown(artifact);
  assert.match(md, /\$42\.6M/);
  assert.match(md, /\| Quarter \| Target ARR \| Gross Margin \|/);
  assert.match(md, /Elena Vance/);
  assert.match(md, /Speaker notes: Opening speaker cue/);

  const escapedMd = presentationToMarkdown({
    title: "Escaping Check",
    slides: [
      {
        title: "Table Escaping",
        table: {
          headers: ["Path", "Expression"],
          rows: [["C:\\docs\\team", "a\\|b | c"]],
        },
      },
    ],
  });
  assert.match(escapedMd, /\| C:\\\\docs\\\\team \| a\\\\\\\|b \\\| c \|/);
});

it("validates all preset themes, custom themes, structural caps, and legacy bullet-only presentations", async () => {
  const { renderOffice } = await import("../server/documents/renderer.mjs");

  for (const themeId of PRESENTATION_THEME_IDS) {
    const compiled = compilePresentation({
      title: `Theme ${themeId}`,
      presentation: { theme: themeId, subtitle: "Check" },
      slides: [{ title: "Cover" }, { title: "Body", bullets: ["Lead: detail"] }],
    });
    assert.equal(compiled.theme.id, themeId);
    assert.equal(compiled.slides[0].layout, "title");
    assert.equal(compiled.slides[1].layout, "content");
  }

  const customBytes = await renderOffice(
    {
      kind: "presentation",
      title: "Custom Brand Deck",
      presentation: {
        customTheme: {
          name: "Brand Custom",
          primary: "#102A43",
          accent: "#D9480F",
          background: "#F8FAFC",
          headingFont: "Georgia",
          bodyFont: "Arial",
        },
      },
      slides: [{ title: "Cover" }, { title: "Details", bullets: ["One: two"] }],
    },
    "pptx",
  );
  assert.equal(customBytes.subarray(0, 2).toString(), "PK");

  // Invalid 8-digit RGBA hex or malformed custom color must be rejected cleanly.
  await assert.rejects(
    () =>
      renderOffice(
        {
          kind: "presentation",
          title: "Bad Hex",
          presentation: { customTheme: { accent: "#112233FF" } },
          slides: [{ title: "Slide 1", bullets: ["Hello"] }],
        },
        "pptx",
      ),
    /6-character hex/i,
  );

  // Structural caps on rich slide structures
  await assert.rejects(
    () =>
      renderOffice(
        {
          kind: "presentation",
          title: "Bad Chart",
          slides: [
            {
              title: "Mismatch",
              chart: { type: "bar", categories: ["A", "B"], series: [{ name: "S", values: [1] }] },
            },
          ],
        },
        "pptx",
      ),
    /match the number of categories/i,
  );
  await assert.rejects(
    () =>
      renderOffice(
        {
          kind: "presentation",
          title: "Bad Metrics",
          slides: [
            {
              title: "Too many metrics",
              metrics: Array.from({ length: 9 }, (_, i) => ({ value: String(i), label: `M${i}` })),
            },
          ],
        },
        "pptx",
      ),
    /1 to 8 items/i,
  );

  // Legacy bullet-only deck compiles cleanly and preserves slide 1 bullets
  const legacyCompiled = compilePresentation({
    title: "Plano",
    slides: [
      { title: "Introdução", bullets: ["Revisão"] },
      { title: "Next", bullets: ["Launch"] },
    ],
  });
  assert.equal(legacyCompiled.slides[0].layout, "title");
  const slide1Texts = legacyCompiled.slides[0].elements
    .filter((e) => e.type === "text")
    .flatMap((e) => e.runs.map((r) => r.text))
    .join(" ");
  assert.match(slide1Texts, /Revisão/);

  // Explicit tone: "light" on a cover slide produces dark readable text on the light background.
  const lightCover = compilePresentation({
    title: "Light Cover",
    presentation: { theme: "ocean-depths" },
    slides: [{ layout: "title", tone: "light", title: "Annual Strategy", subtitle: "Light Canvas" }],
  });
  assert.equal(lightCover.slides[0].tone, "light");
  assert.equal(lightCover.slides[0].background, "F6F9FB");
  const coverTitleEl = lightCover.slides[0].elements.find((e) => e.type === "text" && e.runs.some((r) => r.text === "Annual Strategy"));
  assert.ok(coverTitleEl && coverTitleEl.type === "text");
  assert.notEqual(coverTitleEl.color.toUpperCase(), "F8FAFC", "light cover title must use dark text, not darkText");
});

it("turns a chart or timeline slide without its data into a content slide", () => {
  const { slides } = compilePresentation({
    title: "Plan",
    slides: [{ title: "Cover" }, { layout: "chart", title: "Sales", bullets: ["Up a little"] }, { layout: "timeline", title: "Steps", bullets: ["Start in May"] }],
  });
  assert.match(JSON.stringify(slides[1]?.elements), /Up a little/);
  assert.match(JSON.stringify(slides[2]?.elements), /Start in May/);
});

it("renders signed chart values cleanly across bar/horizontal-bar/line, rejects negative stacked-bar, and preserves 8+ closing items", async () => {
  const { renderOffice } = await import("../server/documents/renderer.mjs");

  const signedDeckSource = {
    kind: "presentation" as const,
    title: "Signed & Closing Deck",
    slides: [
      {
        layout: "chart" as const,
        title: "Horizontal variance",
        chart: {
          type: "horizontal-bar" as const,
          categories: ["Loss", "Flat", "Gain"],
          series: [{ name: "Net", values: [-12, 0, 18] }],
          unit: "$",
        },
      },
      {
        layout: "chart" as const,
        title: "Vertical variance",
        chart: {
          type: "bar" as const,
          categories: ["Loss", "Flat", "Gain"],
          series: [{ name: "Net", values: [-12, 0, 18] }],
          unit: "$",
        },
      },
      {
        layout: "chart" as const,
        title: "Trend variance",
        chart: {
          type: "line" as const,
          categories: ["Q1", "Q2", "Q3"],
          series: [{ name: "Net", values: [-12, 0, 18] }],
          unit: "$",
        },
      },
      {
        layout: "closing" as const,
        title: "Eight action steps",
        steps: Array.from({ length: 8 }, (_, i) => ({
          title: `Step ${i + 1}`,
          detail: `Owner ${i + 1}`,
        })),
      },
      {
        layout: "closing" as const,
        title: "Ten bullet follow-ups",
        bullets: Array.from({ length: 10 }, (_, i) => `Action item ${i + 1}`),
      },
    ],
  };

  const compiled = compilePresentation(signedDeckSource);
  // Slide 1 (0): horizontal-bar with [-12, 0, 18]
  const hTexts = compiled.slides[0].elements
    .filter((e) => e.type === "text")
    .flatMap((e) => e.runs.map((r) => r.text));
  assert.ok(hTexts.includes("-$12"), "negative horizontal bar must label -$12");
  assert.ok(hTexts.includes("$0"));
  assert.ok(hTexts.includes("$18"));
  const hBars = compiled.slides[0].elements.filter(
    (e) => e.type === "shape" && e.shape === "rect" && e.w > 0 && e.h > 0 && e.y > 1.5 && e.h < 1,
  );
  assert.equal(hBars.length, 3);
  assert.ok(hBars[0].x < hBars[1].x, "negative horizontal bar must extend left of zero baseline");
  assert.ok(hBars[2].x >= hBars[1].x, "positive horizontal bar must start at zero baseline");

  // Slide 2 (1): vertical bar with [-12, 0, 18]
  const vTexts = compiled.slides[1].elements
    .filter((e) => e.type === "text")
    .flatMap((e) => e.runs.map((r) => r.text));
  assert.ok(vTexts.includes("-$12"));
  const vBars = compiled.slides[1].elements.filter(
    (e) => e.type === "shape" && e.shape === "rect" && e.w < 4 && e.y > 1.3 && e.x > 1,
  );
  assert.equal(vBars.length, 3);
  assert.ok(vBars[0].y > vBars[2].y, "negative vertical bar top (zeroY) must sit below positive vertical bar top");
  assert.ok(vBars[0].y + vBars[0].h > vBars[1].y + vBars[1].h, "negative bar bottom must drop below zero baseline");

  // Slide 3 (2): line chart with [-12, 0, 18]
  const lTexts = compiled.slides[2].elements
    .filter((e) => e.type === "text")
    .flatMap((e) => e.runs.map((r) => r.text));
  assert.ok(lTexts.includes("-$12"));
  const lDots = compiled.slides[2].elements.filter((e) => e.type === "shape" && e.shape === "ellipse");
  assert.equal(lDots.length, 3);
  assert.ok(lDots[0].y > lDots[1].y && lDots[1].y > lDots[2].y, "line points must follow true signed vertical order (-12 < 0 < 18)");

  // Closing slides: 8-step keeps 01..08 on one slide; 10-bullet paginates 01..08 + 09..10 across 2 slides.
  assert.equal(compiled.slides.length, 6);
  const closing8Texts = compiled.slides[3].elements
    .filter((e) => e.type === "text")
    .flatMap((e) => e.runs.map((r) => r.text))
    .join(" ");
  assert.match(closing8Texts, /08/);
  assert.match(closing8Texts, /Step 8/);

  const closing10P1 = compiled.slides[4].elements
    .filter((e) => e.type === "text")
    .flatMap((e) => e.runs.map((r) => r.text))
    .join(" ");
  const closing10P2 = compiled.slides[5].elements
    .filter((e) => e.type === "text")
    .flatMap((e) => e.runs.map((r) => r.text))
    .join(" ");
  assert.match(closing10P1, /01/);
  assert.match(closing10P1, /08/);
  assert.match(closing10P2, /09/);
  assert.match(closing10P2, /10/);
  assert.match(closing10P2, /Action item 10/);

  // Export PPTX ZIP and verify -$12 and Step 8 / Action item 10 survive into slide XML
  const pptxBytes = await renderOffice(signedDeckSource, "pptx");
  const zip = await JSZip.loadAsync(pptxBytes, { checkCRC32: true });
  const slide1Xml = await member(zip, "ppt/slides/slide1.xml");
  const slide4Xml = await member(zip, "ppt/slides/slide4.xml");
  const slide6Xml = await member(zip, "ppt/slides/slide6.xml");
  assert.match(slide1Xml, /-\$12/);
  assert.match(slide4Xml, /Step 8/);
  assert.match(slide6Xml, /Action item 10/);

  // Stacked-bar charts must reject negative values cleanly
  assert.throws(
    () =>
      compilePresentation({
        title: "Invalid stacked",
        slides: [
          {
            title: "Bad",
            chart: { type: "stacked-bar", categories: ["A"], series: [{ name: "S1", values: [-5] }] },
          },
        ],
      }),
    /zero or positive/i,
  );
  await assert.rejects(
    () =>
      renderOffice(
        {
          kind: "presentation",
          title: "Invalid stacked",
          slides: [
            {
              title: "Bad",
              chart: { type: "stacked-bar", categories: ["A"], series: [{ name: "S1", values: [-5] }] },
            },
          ],
        },
        "pptx",
      ),
    /zero or positive/i,
  );
});
