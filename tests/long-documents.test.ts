// A long document must reach the model whole. Each test reads like the model does: it follows only the
// position the last result gave, and fails if any line never arrived.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, before, beforeEach } from "node:test";
import { resultCharsForContext } from "../server/core/read-budget.ts";
import { readTemporaryFiles } from "../server/documents/attachment.ts";
import { extractPdfTextFromBytes } from "../server/documents/pdf-extract.mjs";
import { renderOffice } from "../server/documents/render.ts";
import { textWindow } from "../server/documents/text-window.mjs";
import { archiveToolOutput, clearContextArchive } from "../server/engine/context-archive.ts";
import { RunSession } from "../server/engine/session.ts";
import { FILE_TOOLS } from "../server/files/tools.ts";
import { probeSandbox, resetFileHelper } from "../server/files/sandbox/index.ts";
import { storeChatFile } from "../server/store/chat-files.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { TOOLS } from "../server/tools/index.ts";
import type { Chat } from "../shared/types.ts";
import { startTestBroker, type TestBrokerHarness } from "./helpers/broker-harness.ts";
import { assemblePdf } from "./helpers/pdf.ts";

// The document worker needs macOS Seatbelt or Linux Bubblewrap.
const confined = process.platform === "win32" ? test.skip : test;
const CONTEXTS = [32_000, 128_000, 1_048_576];
const line = (n: number) => `LINE_${n}_ fixture clause about the example plan`;
const seen = (text: string) => (text.match(/LINE_\d+_/g) ?? []).map(mark => Number(mark.slice(5, -1)));

function pdf(pages: number, linesPerPage: number): Buffer {
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${Array.from({ length: pages }, (_, i) => `${4 + i * 2} 0 R`).join(" ")}] /Count ${pages} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  const height = linesPerPage * 12 + 40;
  for (let p = 0; p < pages; p++) {
    const draw = Array.from({ length: linesPerPage }, (_, i) =>
      `BT /F1 8 Tf 20 ${height - 20 - i * 12} Td (${line(p * linesPerPage + i)}) Tj ET`).join("\n");
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 ${height}] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + p * 2} 0 R >>`,
      `<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`);
  }
  return assemblePdf(objects);
}

let harness: TestBrokerHarness;
let folder: string;
before(async () => {
  harness = startTestBroker();
  folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-long-documents-")));
  if (process.platform !== "win32") assert.equal((await probeSandbox()).level, "os");
  await harness.client.call("permissions.folder", { path: folder, mode: "read" });
});
after(() => { resetFileHelper(); harness.close(); fs.rmSync(folder, { recursive: true, force: true }); });
beforeEach(() => {
  clearContextArchive();
  resetUser(LOCAL_USER).folders.push({ id: "fld_long", path: folder, name: "Fixtures", mode: "read", writePolicy: "ask", addedAt: 1 });
});

function open(contextWindow: number, id = "chat_long") {
  const state = user(LOCAL_USER);
  state.chats = state.chats.filter(chat => chat.id !== id);
  const chat: Chat = { id, title: "Fixture", projectId: null, createdAt: 1, updatedAt: 1, model: null, pinned: false,
    memoryPaused: false, running: false, waiting: null, preview: "", privateSources: [] };
  state.chats.push(chat);
  const session = new RunSession(LOCAL_USER, chat, { provider: "test", id: "test", name: "Test" }, [...TOOLS, ...FILE_TOOLS]);
  session.maxReadChars = resultCharsForContext(contextWindow);
  return session;
}

let call = 0;
/** Follows the continuation note in each result, and nothing else. */
async function readAll(session: RunSession, tool: string, args: Record<string, unknown>) {
  const lines = new Set<number>();
  let reads = 0;
  let at: Record<string, unknown> = {};
  for (;;) {
    reads++;
    const result = await session.callTool(`read-${++call}`, tool, { ...args, ...at });
    assert.equal(result.isError, false, result.text.slice(0, 300));
    assert.equal(result.paged, true, `${tool} says its result already fits`);
    assert.ok(result.text.length <= session.maxReadChars, `${result.text.length} characters fit ${session.maxReadChars}`);
    for (const n of seen(result.text)) lines.add(n);
    const note = result.text.slice(-600);
    const page = /start_page=(\d+)/.exec(note)?.[1];
    const position = /start_at=(\d+)/.exec(note)?.[1];
    if (!page && !position) return { lines, reads };
    const next = { ...(page ? { start_page: Number(page) } : {}), ...(position ? { start_at: Number(position) } : {}) };
    assert.notDeepEqual(next, at, "every read moves forward");
    at = next;
    assert.ok(reads < 200, "the note must lead to the end");
  }
}

function assertComplete(lines: Set<number>, total: number, what: string) {
  const missing = Array.from({ length: total }, (_, i) => i).filter(n => !lines.has(n));
  assert.deepEqual(missing.slice(0, 5), [], `${what}: ${missing.length} of ${total} lines never reached the model`);
}

confined("every line of a long PDF, Office or text file in the chat reaches the model, at every model size", async () => {
  const rows = Array.from({ length: 1_000 }, (_, i) => line(i));
  const fixtures: [string, string, Buffer, number][] = [
    ["plan.pdf", "application/pdf", pdf(16, 60), 960],
    // One page can be longer than a whole read.
    ["dense.pdf", "application/pdf", pdf(2, 500), 1_000],
    ["plan.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      await renderOffice({ kind: "document", title: "Plan", markdown: rows.join("\n\n") }, "docx"), 1_000],
    ["plan.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      await renderOffice({ kind: "spreadsheet", title: "Plan", columns: ["Clause"], rows: rows.map(row => [row]) }, "xlsx"), 1_000],
    ["plan.txt", "text/plain", Buffer.from(rows.join("\n")), 1_000],
  ];
  for (const [name, mime, bytes, total] of fixtures) {
    await Promise.all(CONTEXTS.map(async context => {
      const session = open(context, "chat_" + context);
      const file = storeChatFile(session.state, session.chatId, name, mime, bytes, "upload");
      const { lines, reads } = await readAll(session, "read_chat_file", { file_id: file.id });
      assertComplete(lines, total, `${name} with a ${context} token model`);
      if (context > 1_000_000) assert.equal(reads, 1, `${name} took ${reads} reads on a large model`);
      session.stop();
    }));
  }
});

confined("a shared-folder text file is read to its last line, with or without line breaks", async () => {
  const text = Array.from({ length: 1_000 }, (_, i) => `${line(i)} клауза 😀`).join("\n");
  fs.writeFileSync(path.join(folder, "plan.txt"), text);
  fs.writeFileSync(path.join(folder, "one-line.txt"), text.replaceAll("\n", " "));
  for (const context of CONTEXTS) {
    const session = open(context);
    for (const name of ["plan.txt", "one-line.txt"]) {
      const { lines } = await readAll(session, "files_read", { path: path.join(folder, name) });
      assertComplete(lines, 1_000, `${name} with a ${context} token model`);
    }
    session.stop();
  }
});

confined("a saved file and a shared-folder PDF are read to the end the same way", async () => {
  fs.writeFileSync(path.join(folder, "plan.pdf"), pdf(2, 500));
  const text = Array.from({ length: 1_000 }, (_, i) => line(i)).join("\n");
  for (const context of CONTEXTS) {
    const session = open(context);
    assertComplete((await readAll(session, "files_read", { path: path.join(folder, "plan.pdf") })).lines, 1_000, "shared PDF");
    const file = storeChatFile(session.state, session.chatId, "saved.txt", "text/plain", Buffer.from(text), "upload");
    assertComplete((await readAll(session, "search_saved_files", { file_id: file.id })).lines, 1_000, "saved file");
    session.stop();
  }
});

// Runs the extractor directly, so a planted fault can be tested without the confined worker.
test("a page longer than one read continues exactly where it stopped", async () => {
  const lines = new Set<number>();
  let startAt: number | undefined;
  for (let reads = 0; reads < 50; reads++) {
    const part = await extractPdfTextFromBytes(pdf(1, 500), { startPage: 1, startAt, maxChars: 5_000 });
    assert.ok(part.ok);
    for (const n of seen(part.text)) lines.add(n);
    startAt = part.nextAt;
    if (startAt === undefined) break;
  }
  assertComplete(lines, 500, "dense page");
});

confined("several connected files share one read, and each says where to continue", async () => {
  const long = { name: "long.pdf" };
  const bytes = new Map<string, Buffer>([["short.txt", Buffer.from("short note")], [long.name, pdf(40, 60)]]);
  const fetch = async (file: { name: string }) => Buffer.from(bytes.get(file.name)!);
  const both = await readTemporaryFiles([{ name: "short.txt" }, long], fetch, { maxChars: 30_000 });
  assert.equal(both.paged, true);
  assert.match(both.text, /short note/);
  assert.ok(both.text.length > 25_000 && both.text.length < 31_000, "a short file leaves its room to the next one");
  const lines = new Set(seen(both.text));
  let next = /start_page=(\d+)/.exec(both.text.slice(-600))?.[1];
  assert.ok(next, "the long file says where it stopped");
  while (next) {
    const more: { text: string } = await readTemporaryFiles([long], fetch, { startPage: Number(next), maxChars: 30_000 });
    for (const n of seen(more.text)) lines.add(n);
    next = /start_page=(\d+)/.exec(more.text.slice(-600))?.[1];
  }
  assertComplete(lines, 2_400, "connected file");
  await assert.rejects(readTemporaryFiles([long, { name: "short.txt" }], fetch, { startAt: 10 }), /one file at a time/);
});

test("a very long archived output can be read in order and searched to its last line", async () => {
  const total = 20_000;
  const text = Array.from({ length: total }, (_, i) => `${line(i)} 😀`).join("\n");
  assert.ok(text.length > 1_000_000);
  const session = open(1_048_576);
  const { id } = archiveToolOutput({ chatId: "chat_long", toolName: "run_code", text });
  const lines = new Set<number>();
  let offset: number | undefined = 0;
  let lookups = 0;
  while (offset !== undefined) {
    const result = await session.callTool(`lookup-${++lookups}`, "search_tool_output", { id, offset });
    assert.ok(result.text.length <= session.maxReadChars);
    assert.equal(result.text.includes("\uFFFD"), false, "no character is cut in half");
    for (const n of seen(result.text)) lines.add(n);
    const next: string | undefined = /offset=(\d+)/.exec(result.text.slice(-400))?.[1];
    offset = next === undefined ? undefined : Number(next);
  }
  assertComplete(lines, total, "archived output");
  assert.ok(lookups <= 12, `${lookups} lookups`);
  const found = await session.callTool("find", "search_tool_output", { id, query: `LINE_${total - 1}_` });
  assert.match(found.text, new RegExp(`LINE_${total - 1}_`));
  session.stop();
});

test("a cut never loses or repeats text", () => {
  for (const text of ["a".repeat(5_000), "plain words ".repeat(500), "😀".repeat(2_500), Array.from({ length: 400 }, (_, i) => line(i)).join("\n")]) {
    for (const max of [500, 777, 4_999]) {
      let joined = "";
      for (let at: number | undefined = 0; at !== undefined;) {
        const part = textWindow(text, at, max);
        assert.ok(part.text.length > 0 && part.text.length <= max && !/[\uD800-\uDBFF]$/.test(part.text));
        joined += part.text;
        at = part.next;
      }
      assert.equal(joined, text);
    }
  }
});
