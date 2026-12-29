// Deterministic end-to-end tests for OS-confined PDF reading across:
// 1. Offline document-worker extraction (pdfmake-rendered tables, FlateDecode + ToUnicode CMap,
//    multi-page pagination, scanned/image-only PDFs, password-protected PDFs, invalid/oversized fail-closed).
// 2. Chat attachments (POST /chats/:id/files -> sendMessage -> model prompt receives extracted text
//    and session.privateTokens tracks sensitive values from inside the PDF).
// 3. read_chat_file tool (pagination, connector-downloaded PDF attachments, cross-chat isolation, untrusted wrap).
// 4. files_read on shared-folder PDFs through real OS-confined file-worker + document-worker (including symlink/outside-folder refusals).

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { setImmediate } from "node:timers/promises";
import zlib from "node:zlib";
import sharp from "sharp";
import { registerModelProvider, type ModelProviderAdapter, type TurnRequest } from "../server/core/providers.ts";
import { readPdfDocument } from "../server/documents/attachment.ts";
import { extractPdfTextFromBytes } from "../server/documents/pdf-extract.mjs";
import { extractPdfText, MAX_PDF_EXTRACT_BYTES, prepareOcrImage } from "../server/documents/pdf.ts";
import { renderOffice } from "../server/documents/render.ts";
import { onRunCompleted, retry, sendMessage } from "../server/engine/run.ts";
import { RunSession } from "../server/engine/session.ts";
import { FILE_TOOLS } from "../server/files/tools.ts";
import { probeSandbox, resetFileHelper } from "../server/files/sandbox/index.ts";
import { artifactRoutes } from "../server/routes/artifacts.ts";
import { storeChatFile } from "../server/store/chat-files.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { TOOLS } from "../server/tools/index.ts";
import type { Chat, ModelInfo } from "../shared/types.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { documentTimeouts } from "./helpers/document-timeouts.ts";
import { assemblePdf } from "./helpers/pdf.ts";

/** Builds a 2-page PDF with FlateDecode streams and a /ToUnicode CMap (matching real bank/credit-card PDFs). */
function buildFlateToUnicodePdf(): Buffer {
  // Custom glyph map: <0001>..'Z' via bfchar + bfrange so decoding MUST use /ToUnicode CMap!
  const alphabet = "EXAMPLE BANK CARD 0000 MERCHANT PAGE TWO BALANCE $98.76";
  const uniqueChars = [...new Set(alphabet)];
  const charToHex = new Map<string, string>();
  const bfcharLines: string[] = [];
  uniqueChars.forEach((ch, idx) => {
    const glyphHex = (idx + 1).toString(16).toUpperCase().padStart(4, "0");
    const unicodeHex = ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0");
    charToHex.set(ch, glyphHex);
    bfcharLines.push(`<${glyphHex}> <${unicodeHex}>`);
  });
  const encodeGlyphs = (s: string) => `<${[...s].map((c) => charToHex.get(c)!).join("")}>`;

  const cmap = [
    "/CIDInit /ProcSet findresource begin",
    "12 dict begin",
    "begincmap",
    "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Ordering (UCS) /Supplement 0 >> def",
    "/CMapName /Adobe-Identity-UCS def",
    "/CMapType 2 def",
    "1 begincodespacerange",
    "<0000> <FFFF>",
    "endcodespacerange",
    `${bfcharLines.length} beginbfchar`,
    ...bfcharLines,
    "endbfchar",
    "endcmap",
    "CMapName currentdict /CMap defineresource pop",
    "end",
    "end",
  ].join("\n");

  const page1Stream = zlib.deflateSync(
    Buffer.from(
      `BT /F1 12 Tf 50 740 Td ${encodeGlyphs("EXAMPLE BANK CARD 0000")} Tj 0 -24 Td ${encodeGlyphs("MERCHANT $98.76")} Tj ET`,
      "latin1",
    ),
  );
  const page2Stream = zlib.deflateSync(
    Buffer.from(
      `BT /F1 12 Tf 50 740 Td ${encodeGlyphs("PAGE TWO BALANCE $98.76")} Tj ET`,
      "latin1",
    ),
  );

  const cmapBuf = Buffer.from(cmap, "latin1");
  return assemblePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 5 0 R /Resources << /Font << /F1 7 0 R >> >> >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 6 0 R /Resources << /Font << /F1 7 0 R >> >> >>",
    `<< /Length ${page1Stream.length} /Filter /FlateDecode >>\nstream\n${page1Stream.toString("binary")}\nendstream`,
    `<< /Length ${page2Stream.length} /Filter /FlateDecode >>\nstream\n${page2Stream.toString("binary")}\nendstream`,
    "<< /Type /Font /Subtype /Type0 /BaseFont /FakeBankFont /Encoding /Identity-H /DescendantFonts [8 0 R] /ToUnicode 9 0 R >>",
    "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /FakeBankFont /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /DW 600 >>",
    `<< /Length ${cmapBuf.length} >>\nstream\n${cmapBuf.toString("binary")}\nendstream`,
  ]);
}

/** Builds a valid PDF with a drawing rectangle and ZERO text operators (simulates a scanned PDF). */
function buildScannedPdf(): Buffer {
  const draw = "0.5 0.5 0.5 rg 72 72 468 648 re f";
  return assemblePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>",
    `<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`,
  ]);
}

/** Builds a PDF carrying a Standard /Encrypt dictionary whose user password is non-empty. */
function buildEncryptedPdf(): Buffer {
  const hex32 = "0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF";
  return assemblePdf(
    [
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>",
      `<< /Filter /Standard /V 1 /R 2 /O <${hex32}> /U <${hex32}> /P -4 >>`,
    ],
    " /Encrypt 4 0 R /ID [<0123456789ABCDEF> <0123456789ABCDEF>]",
  );
}

function makeChat(id: string): Chat {
  return {
    id,
    title: "New chat",
    projectId: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    model: null,
    pinned: false,
    memoryPaused: false,
    running: false,
    waiting: null,
    preview: "",
    privateSources: [],
  };
}

describe("Sandboxed PDF reading (document-worker, chat attachments, read_chat_file, files_read)", () => {
  it("fails closed when broker is not active (never parses PDFs in the main Node process)", async () => {
    const res = await extractPdfText(buildScannedPdf());
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.code, "extract-failed");
  });

  it("extracts tables, FlateDecode + ToUnicode CMap text, pagination, and handles scanned/encrypted/malformed PDFs inside OS-confined document-worker", async (t) => {
    if (process.platform === "win32") return; // OS-confined document-worker requires macOS Seatbelt or Linux Bubblewrap.
    const broker = startTestBroker();
    t.after(() => broker.close());

    // 1. Real pdfmake-generated statement PDF (headings + multi-column table + prose).
    const statementPdf = await renderOffice(
      {
        kind: "document",
        title: "Example Bank Card 0000 Statement",
        markdown: [
          "# Example Bank Card 0000",
          "",
          "Account reference: EXAMPLE-ACCT-884120991",
          "",
          "| Date | Merchant | Amount |",
          "|---|---|---|",
          "| 2026-11-01 | Amazon.com Marketplace | $42.19 |",
          "| 2026-11-04 | Whole Foods Market | $118.50 |",
          "| 2026-11-12 | AWS Cloud Services | $27.00 |",
        ].join("\n"),
      },
      "pdf",
    );
    const extracted = await extractPdfText(statementPdf);
    assert.equal(extracted.ok, true, JSON.stringify(extracted));
    if (!extracted.ok) return;
    assert.equal(extracted.pageCount, 1);
    assert.equal(extracted.noText, false);
    assert.equal(extracted.truncated, false);
    assert.match(extracted.text, /Example Bank Card 0000/);
    assert.match(extracted.text, /EXAMPLE-ACCT-884120991/);
    assert.match(extracted.text, /Amazon\.com Marketplace/);
    assert.match(extracted.text, /\$42\.19/);
    assert.match(extracted.text, /Whole Foods Market/);
    assert.match(extracted.text, /\$118\.50/);

    // 2. Real FlateDecode + /ToUnicode CMap multi-page PDF + page-range pagination.
    const bankPdf = buildFlateToUnicodePdf();
    const allPages = await extractPdfText(bankPdf);
    assert.equal(allPages.ok, true, JSON.stringify(allPages));
    if (!allPages.ok) return;
    assert.equal(allPages.pageCount, 2);
    assert.equal(allPages.startPage, 1);
    assert.equal(allPages.endPage, 2);
    assert.equal(allPages.truncated, false);
    assert.match(allPages.text, /--- Page 1 of 2 ---/);
    assert.match(allPages.text, /EXAMPLE BANK CARD 0000/);
    assert.match(allPages.text, /MERCHANT \$98\.76/);
    assert.match(allPages.text, /--- Page 2 of 2 ---/);
    assert.match(allPages.text, /PAGE TWO BALANCE \$98\.76/);

    const page2Only = await extractPdfText(bankPdf, { startPage: 2, endPage: 2 });
    assert.equal(page2Only.ok, true);
    if (!page2Only.ok) return;
    assert.equal(page2Only.startPage, 2);
    assert.equal(page2Only.endPage, 2);
    assert.doesNotMatch(page2Only.text, /EXAMPLE BANK CARD 0000/);
    assert.match(page2Only.text, /PAGE TWO BALANCE \$98\.76/);

    const page1Only = await extractPdfText(bankPdf, { startPage: 1, endPage: 1 });
    assert.equal(page1Only.ok, true);
    if (!page1Only.ok) return;
    assert.equal(page1Only.truncated, true, "stopping before final page marks truncated:true");
    assert.equal(page1Only.endPage, 1);

    // Scan an embedded image with no text layer in the same confined process as PDF.js.
    const jpeg = await sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="800" height="160"><rect width="100%" height="100%" fill="white"/><text x="40" y="110" font-size="80">INVOICE 1234</text></svg>')).jpeg().toBuffer();
    const draw = "q 400 0 0 80 0 0 cm /Im1 Do Q";
    const imagePdf = assemblePdf([
      "<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 80] /Resources << /XObject << /Im1 5 0 R >> >> /Contents 4 0 R >>",
      `<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`,
      `<< /Type /XObject /Subtype /Image /Width 800 /Height 160 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n${jpeg.toString("latin1")}\nendstream`,
    ]);
    const recognized = await extractPdfText(imagePdf, { ocr: true });
    assert.ok(recognized.ok, JSON.stringify(recognized));
    assert.match(recognized.text, /Offline OCR[\s\S]*INVOICE 1234/i);
    assert.deepEqual(recognized.ocrPages?.map(p => p.page), [1]);
    assert.equal(typeof recognized.ocrPages?.[0]?.uncertain, "boolean");
    // 3. Scanned / image-only PDF reports noText:true cleanly.
    const scanned = await extractPdfText(buildScannedPdf());
    assert.equal(scanned.ok, true, JSON.stringify(scanned));
    if (!scanned.ok) return;
    assert.equal(scanned.noText, true);
    assert.equal(scanned.pageCount, 1);
    assert.equal(scanned.text, "");
    assert.equal(scanned.ocrPages, undefined);

    // 4. Password-protected PDF returns typed password-protected error.
    const encrypted = await extractPdfText(buildEncryptedPdf());
    assert.equal(encrypted.ok, false);
    if (!encrypted.ok) {
      assert.equal(encrypted.code, "password-protected");
      assert.match(encrypted.error, /password-protected/i);
    }

    // 5. Non-PDF, empty, corrupted, and oversized inputs fail closed cleanly.
    const notPdf = await extractPdfText(Buffer.from("plain text pretending to be pdf"));
    assert.equal(notPdf.ok, false);
    if (!notPdf.ok) assert.equal(notPdf.code, "invalid-pdf");

    const corruptPdf = await extractPdfText(Buffer.from("%PDF-1.7\nnot valid pdf objects at all\n%%EOF"));
    assert.equal(corruptPdf.ok, false);

    const tooBig = await extractPdfText(Buffer.alloc(MAX_PDF_EXTRACT_BYTES + 1, 0x20));
    assert.equal(tooBig.ok, false);
    if (!tooBig.ok) assert.equal(tooBig.code, "too-large");
  });

  it("tracks unreadable pages in the requested range and renders only the selected PDF page for visual OCR", async t => {
    if (process.platform === "win32") return;
    const broker = startTestBroker();
    t.after(() => broker.close());
    const pdf = assemblePdf([
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 400] >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 100] >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] >>",
    ]);
    const result = await extractPdfText(pdf, { ocr: true, startPage: 2, endPage: 2 });
    assert.ok(result.ok, JSON.stringify(result));
    assert.equal(result.noText, true);
    assert.equal(result.truncated, true);
    assert.deepEqual(result.ocrPages, [{ page: 2, uncertain: true }]);

    const reviewed: number[] = [];
    const online = await readPdfDocument("scan.pdf", pdf, { startPage: 2, endPage: 3 }, undefined, {
      requested: false,
      read: async ({ page }) => {
        reviewed.push(page!);
        return page === 2 ? { notice: "Already requested", duplicate: true } : { text: "Primary 13 September" };
      },
    });
    assert.ok(online.ok && !online.noText);
    assert.deepEqual(reviewed, [2, 3]);
    assert.match(online.text, /Online OCR, page 3[\s\S]*Primary 13 September/);

    const pixels = Buffer.from(await prepareOcrImage(pdf, 2), "base64");
    const image = await sharp(pixels).metadata();
    assert.equal(image.format, "jpeg");
    assert.equal(image.width, 800);
    assert.equal(image.height, 200);
    assert.equal(pixels.includes("%PDF-"), false);
    await assert.rejects(prepareOcrImage(pdf));
    await assert.rejects(prepareOcrImage(pdf, 0));
    await assert.rejects(prepareOcrImage(pdf, 4));
    await assert.rejects(prepareOcrImage(buildEncryptedPdf(), 1));
  });

  it("keeps a scanned PDF readable when offline OCR is too slow for it", async t => {
    const page = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>";
    const pdf = assemblePdf([
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>", page, page,
    ]);
    // Every look at the clock takes 20 seconds: page 1 is returned, and page 2 is left for the next read.
    let now = 0;
    const clock = t.mock.method(performance, "now", () => now += 20_000);
    const partial = await extractPdfTextFromBytes(pdf, { ocr: true });
    clock.mock.restore();
    assert.ok(partial.ok, JSON.stringify(partial));
    assert.equal(partial.endPage, 1);
    assert.equal(partial.truncated, true);
    assert.deepEqual(partial.ocrPages, [{ page: 1, uncertain: true }]);

    if (process.platform === "win32") return;
    const broker = startTestBroker();
    t.after(() => broker.close());
    const timers = documentTimeouts(t, 1);
    const reviewed: number[] = [];
    const online = await readPdfDocument("scan.pdf", pdf, {}, undefined, {
      requested: false,
      read: async ({ page }) => {
        reviewed.push(page!);
        return { text: "Primary 13 September" };
      },
    });
    assert.equal(timers.left, 0);
    assert.ok(online.ok && !online.noText, JSON.stringify(online));
    assert.deepEqual(reviewed, [1, 2]);
    assert.match(online.text, /Online OCR, page 2[\s\S]*Primary 13 September/);
  });

  it("automatically extracts attached PDFs on chat send, tracks PDF private tokens, and supports read_chat_file with strict chat isolation", async (t) => {
    if (process.platform === "win32") return;
    const broker = startTestBroker();
    t.after(() => broker.close());

    resetUser(LOCAL_USER);
    t.after(() => resetUser(LOCAL_USER));

    const state = user(LOCAL_USER);
    const chat = makeChat("pdf-chat-1");
    const otherChat = makeChat("pdf-chat-2");
    chat.model = { provider: "pdf-test-provider", id: "pdf-test-model" };
    state.chats.push(chat, otherChat);
    state.messages[chat.id] = [];
    state.transcripts[chat.id] = [];

    const statementPdf = await renderOffice(
      {
        kind: "document",
        title: "Example Bank Card 0000",
        markdown: "# Example Statement\n\nSecret reference: EXAMPLE-REF-77192044\n\nTotal due: **$123.45**",
      },
      "pdf",
    );

    // 1. Upload via real POST /chats/:id/files route (exact browser upload flow).
    const uploadRes = await artifactRoutes.request(`/chats/${chat.id}/files?name=Example_Bank_Card_0000.pdf`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream", "X-File-Type": "application/pdf" },
      body: new Uint8Array(statementPdf),
    });
    assert.equal(uploadRes.status, 200);
    const uploaded = (await uploadRes.json()) as { id: string; title: string };
    assert.match(uploaded.id, /^art_[a-f0-9]{16}$/);

    // 2. Register a lightweight in-process model provider to capture the exact TurnRequest + RunSession state.
    const captured: { mode: TurnRequest; hasTokenMatch: boolean; opaque: boolean }[] = [];
    const modelInfo: ModelInfo = { provider: "pdf-test-provider", id: "pdf-test-model", name: "PDF Test Model" };
    const adapter: ModelProviderAdapter = {
      id: "pdf-test-provider",
      displayName: "PDF Test Provider",
      order: 999,
      localOnly: true,
      listInfo: async () => ({
        id: "pdf-test-provider",
        name: "PDF Test Provider",
        product: "PDF Test",
        tagline: "In-process test provider",
        routes: [],
        status: "ready",
        localOnly: true,
        models: [modelInfo],
      }),
      allModels: () => [modelInfo],
      modelInfo: () => modelInfo,
      verify: async () => ({ ok: true }),
      removeKey: async () => {},
      completeOnce: async () => "",
      runTurn: async (ctx, mode) => {
        const session = ctx.session as RunSession;
        captured.push({
          mode,
          hasTokenMatch: session.modelIdentifierMatch({ query: "EXAMPLE-REF-77192044" }),
          opaque: Boolean(user(LOCAL_USER).disclosureEvidence?.[chat.id]?.incomplete),
        });
        session.textDelta("Read your Example Bank Card 0000 statement: total due is $123.45.");
        return { failure: null };
      },
    };
    registerModelProvider(adapter);

    // 3. Send user message attaching the PDF with NO client-side `text` (exact browser behavior!).
    const started = sendMessage(LOCAL_USER, chat.id, {
      text: "Summarize my Example Bank Card 0000 statement",
      attachments: [{ id: uploaded.id, name: "Example_Bank_Card_0000.pdf", size: statementPdf.length, mime: "application/pdf" }],
    });
    assert.deepEqual(started, { ok: true });

    for (let i = 0; i < 400 && captured.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(captured.length, 1, "expected model provider to receive turn with extracted PDF");
    const firstTurn = captured[0]!;
    assert.match(firstTurn.mode.content, /Example Bank Card 0000/);
    assert.match(firstTurn.mode.content, /\$123\.45/);
    assert.match(firstTurn.mode.content, /EXAMPLE-REF-77192044/);
    assert.doesNotMatch(firstTurn.mode.content, /cannot be read directly/i);
    assert.equal(firstTurn.hasTokenMatch, true, "private tokens inside attached PDF must be tracked for disclosure protection");
    assert.equal(firstTurn.opaque, false, "fully extracted PDF should clear opaque evidence flag");

    // 4. Scanned PDF attachment reports an honest no-selectable-text note and keeps opaque:true.
    const scannedArt = storeChatFile(state, chat.id, "Scanned_Receipt.pdf", "application/pdf", buildScannedPdf(), "upload");
    const startedScanned = sendMessage(LOCAL_USER, chat.id, {
      text: "Read this scanned receipt",
      attachments: [{ id: scannedArt.id, name: "Scanned_Receipt.pdf", size: 500, mime: "application/pdf" }],
    });
    assert.deepEqual(startedScanned, { ok: true });
    for (let i = 0; i < 400 && captured.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(captured.length, 2);
    assert.match(captured[1]!.mode.content, /no selectable text/i);
    assert.match(captured[1]!.mode.content, /1 \(uncertain\).*read_chat_file.*online_ocr=true/);
    assert.equal(captured[1]!.opaque, true, "unreadable scanned PDF must keep opaque evidence flag set");

    // 5. read_chat_file tool: multi-page pagination, connector-downloaded PDF, and strict cross-chat isolation!
    const readTool = TOOLS.find((tool) => tool.name === "read_chat_file")!;
    assert.ok(readTool, "read_chat_file tool must be registered");
    const connectorPdf = storeChatFile(state, chat.id, "Email_Statement.pdf", "application/pdf", buildFlateToUnicodePdf(), "connector");
    const textFile = storeChatFile(state, chat.id, "notes.txt", "text/plain", Buffer.from("Hello plain text file"), "upload");
    const binFile = storeChatFile(state, chat.id, "archive.bin", "application/octet-stream", Buffer.from([0x00, 0x01, 0x02, 0x03]), "upload");

    const session = new RunSession(LOCAL_USER, chat, modelInfo, [readTool]);
    t.after(() => session.stop());
    const p1 = await session.callTool("rcf-1", "read_chat_file", { file_id: connectorPdf.id, start_page: 1, end_page: 1 });
    assert.equal(p1.isError, false, p1.text);
    assert.match(p1.text, /EXAMPLE BANK CARD 0000/);
    assert.match(p1.text, /start_page=2/);

    const p2 = await session.callTool("rcf-2", "read_chat_file", { file_id: connectorPdf.id, start_page: 2, end_page: 2 });
    assert.equal(p2.isError, false, p2.text);
    assert.match(p2.text, /PAGE TWO BALANCE \$98\.76/);

    const txtOut = await session.callTool("rcf-txt", "read_chat_file", { file_id: textFile.id });
    assert.equal(txtOut.isError, false);
    assert.match(txtOut.text, /Hello plain text file/);

    const binOut = await session.callTool("rcf-bin", "read_chat_file", { file_id: binFile.id });
    assert.equal(binOut.isError, true);
    assert.match(binOut.text, /binary file/i);

    // Cross-chat isolation: otherChat MUST NOT read chat's file_id!
    const otherSession = new RunSession(LOCAL_USER, otherChat, modelInfo, [readTool]);
    t.after(() => otherSession.stop());
    const crossRead = await otherSession.callTool("rcf-cross", "read_chat_file", { file_id: connectorPdf.id });
    assert.equal(crossRead.isError, true);
    assert.match(crossRead.text, /attached in this chat/i);
  });

  it("reads PDFs inside shared folders via OS-confined file-worker + document-worker and refuses symlinked/outside PDFs", async (t) => {
    if (process.platform === "win32") return;
    const broker = startTestBroker();
    t.after(async () => {
      resetFileHelper();
      broker.close();
      await setImmediate();
    });
    const status = await probeSandbox();
    assert.equal(status.level, "os", `expected OS file sandbox, got ${status.detail}`);

    resetUser(LOCAL_USER);
    t.after(() => resetUser(LOCAL_USER));

    const sharedDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-pdf-shared-")));
    const outsideDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-pdf-outside-")));
    t.after(() => {
      resetFileHelper();
      fs.rmSync(sharedDir, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    });

    const pdfInShared = path.join(sharedDir, "chase-statement.pdf");
    const pdfOutside = path.join(outsideDir, "secret.pdf");
    const symlinkPdf = path.join(sharedDir, "link.pdf");
    fs.writeFileSync(pdfInShared, buildFlateToUnicodePdf());
    fs.writeFileSync(pdfOutside, buildFlateToUnicodePdf());
    fs.symlinkSync(pdfOutside, symlinkPdf);

    // Enroll sharedDir in both broker host permissions and runtime state.
    await broker.client.call("permissions.folder", { path: sharedDir, mode: "read" });
    const state = user(LOCAL_USER);
    state.folders.push({ id: "fld_pdf", path: sharedDir, name: "Statements", mode: "read", writePolicy: "ask", addedAt: Date.now() });
    const chat = makeChat("pdf-shared-chat");
    state.chats.push(chat);

    const session = new RunSession(LOCAL_USER, chat, { provider: "test", id: "test", name: "Test" }, FILE_TOOLS);
    t.after(() => session.stop());

    // 1. Legitimate PDF in shared folder extracts cleanly with pagination!
    const ok1 = await session.callTool("fr-1", "files_read", { path: pdfInShared, start_page: 1, end_page: 1 });
    assert.equal(ok1.isError, false, ok1.text);
    assert.match(ok1.text, /EXAMPLE BANK CARD 0000/);
    assert.match(ok1.text, /start_page=2/);

    const ok2 = await session.callTool("fr-2", "files_read", { path: pdfInShared, start_page: 2, end_page: 2 });
    assert.equal(ok2.isError, false, ok2.text);
    assert.match(ok2.text, /PAGE TWO BALANCE \$98\.76/);

    // 2. Symlinked PDF inside shared folder is refused (O_NOFOLLOW / symlink guard).
    const symRes = await session.callTool("fr-sym", "files_read", { path: symlinkPdf });
    assert.equal(symRes.isError, true);

    // 3. PDF outside shared folder is refused.
    const outRes = await session.callTool("fr-out", "files_read", { path: pdfOutside });
    assert.equal(outRes.isError, true);

    // A read grant permits a filled copy in chat, never an in-place write or access outside the grant.
    const inspect = await session.callTool("pdf-inspect", "files_inspect_pdf_form", { path: pdfInShared, page: 2 });
    assert.equal(inspect.isError, false, inspect.text);
    assert.match(inspect.text, /"text":"PAGE".*"text":"TWO"/);
    const placements = [{ page: 2, x: 90, y: 180, text: "Verified" }];
    const filled = await session.callTool("pdf-fill", "files_fill_pdf_form", { path: pdfInShared, placements });
    assert.equal(filled.isError, false, filled.text);
    assert.ok(filled.text.includes(state.artifacts[0].id));
    assert.deepEqual(fs.readFileSync(pdfInShared), buildFlateToUnicodePdf());
    assert.equal((await session.callTool("pdf-link", "files_inspect_pdf_form", { path: symlinkPdf })).isError, true);
    assert.equal((await session.callTool("pdf-outside", "files_fill_pdf_form", { path: pdfOutside, placements })).isError, true);
  });

  it("reproduces multi-turn retry after guest boot failure with 8 attached PDFs: preserves prior turn, retries as prompt, and extracts all PDFs", async (t) => {
    if (process.platform === "win32") return;
    const broker = startTestBroker();
    t.after(() => broker.close());

    resetUser(LOCAL_USER);
    t.after(() => resetUser(LOCAL_USER));

    const state = user(LOCAL_USER);
    const chat = makeChat("pdf-retry-multi-turn");
    chat.model = { provider: "pdf-retry-provider", id: "pdf-retry-model" };
    state.chats.push(chat);

    // Seed Turn 1: completed turn with a legacy unreadable PDF note + tool call + tool result + final assistant reply.
    const oldPdf = storeChatFile(state, chat.id, "20260414-statements-1124-.pdf", "application/pdf", buildFlateToUnicodePdf(), "upload");
    const t1 = Date.now() - 60_000;
    state.messages[chat.id] = [
      {
        id: "msg-u1",
        chatId: chat.id,
        role: "user",
        createdAt: t1,
        text: "Update my expenses sheet with these statements",
        attachments: [{ id: oldPdf.id, name: oldPdf.title, size: 259_000, mime: "application/pdf" }],
      },
      {
        id: "msg-a1",
        chatId: chat.id,
        role: "assistant",
        createdAt: t1 + 5_000,
        status: "done",
        parts: [{ id: "p1", type: "text", text: "I could not read the attached PDFs earlier." }],
      },
    ];
    state.transcripts[chat.id] = [
      {
        role: "user",
        content: `Update my expenses sheet\n\n<attached-file-legacy name="${oldPdf.title}" file_id="${oldPdf.id}" note="The contents of this file type cannot be read directly." />`,
        timestamp: t1,
      },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "tc-1", name: "connector_catalog", arguments: {} }],
        timestamp: t1 + 1_000,
      },
      {
        role: "toolResult",
        toolCallId: "tc-1",
        toolName: "connector_catalog",
        content: [{ type: "text", text: "ok" }],
        isError: false,
        timestamp: t1 + 2_000,
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "I could not read the attached PDFs earlier." }],
        timestamp: t1 + 5_000,
      },
    ];

    const modelInfo: ModelInfo = { provider: "pdf-retry-provider", id: "pdf-retry-model", name: "PDF Retry Model" };
    let attempt = 0;
    const seen: { mode: TurnRequest; transcriptRoles: string[] }[] = [];
    registerModelProvider({
      id: "pdf-retry-provider",
      displayName: "PDF Retry Provider",
      order: 998,
      localOnly: true,
      listInfo: async () => ({
        id: "pdf-retry-provider",
        name: "PDF Retry Provider",
        product: "PDF Retry",
        tagline: "Test provider",
        routes: [],
        status: "ready",
        localOnly: true,
        models: [modelInfo],
      }),
      allModels: () => [modelInfo],
      modelInfo: () => modelInfo,
      verify: async () => ({ ok: true }),
      removeKey: async () => {},
      completeOnce: async () => "",
      runTurn: async (ctx, mode) => {
        attempt++;
        const tr = (state.transcripts[chat.id] ?? []) as { role?: string }[];
        seen.push({ mode, transcriptRoles: tr.map((m) => String(m.role ?? "")) });
        if (attempt === 1) {
          // Simulate guest boot failing inside pi-runner BEFORE op:"user" appends Turn 2 to transcript.
          return { failure: "The Linux guest failed to boot or lost its proxy channel." };
        }
        const session = ctx.session as RunSession;
        session.textDelta("Read all 8 Chase statements successfully.");
        return { failure: null };
      },
    });

    const waitCompletion = () =>
      new Promise<{ status: string }>((resolve) => {
        const off = onRunCompleted((info) => {
          if (info.chatId === chat.id) {
            off();
            resolve({ status: info.status });
          }
        });
      });

    // Turn 2: attach 8 PDFs and send -> fails before transcript records Turn 2.
    const batchPdfs = Array.from({ length: 8 }, (_, idx) =>
      storeChatFile(
        state,
        chat.id,
        `2026${String(idx + 4).padStart(2, "0")}14-statements-1124-.pdf`,
        "application/pdf",
        buildFlateToUnicodePdf(),
        "upload",
      ),
    );
    const done1 = waitCompletion();
    assert.deepEqual(
      sendMessage(LOCAL_USER, chat.id, {
        text: "Try again to read the PDFs and complete the request",
        attachments: batchPdfs.map((art) => ({ id: art.id, name: art.title, size: 259_000, mime: "application/pdf" })),
      }),
      { ok: true },
    );
    assert.equal((await done1).status, "error");
    assert.equal(seen.length, 1);
    // Transcript still ends with Turn 1's completed assistant reply.
    assert.equal(((state.transcripts[chat.id] ?? []) as { role?: string }[]).at(-1)?.role, "assistant");

    // User clicks "Try again" -> MUST NOT pop Turn 1's assistant reply, MUST retry as "prompt",
    // and MUST extract all 8 newly attached PDFs!
    const done2 = waitCompletion();
    assert.deepEqual(retry(LOCAL_USER, chat.id), { ok: true });
    assert.equal((await done2).status, "done");
    assert.equal(seen.length, 2);
    const retried = seen[1]!;
    assert.deepEqual(retried.transcriptRoles, ["user", "assistant", "toolResult", "assistant"]);
    assert.equal(retried.mode.type, "prompt");
    assert.match(retried.mode.content, /Try again to read the PDFs and complete the request/);
    assert.doesNotMatch(retried.mode.content, /cannot be read directly/i);
    for (const art of batchPdfs) {
      assert.ok(retried.mode.content.includes(`file_id="${art.id}"`), `expected ${art.id} in retried prompt`);
    }
    const matches = retried.mode.content.match(/EXAMPLE BANK CARD 0000/g) ?? [];
    assert.equal(matches.length, 8, "all 8 attached PDFs must be extracted on retry");

    // Earlier Turn 1 PDF (even with a legacy unreadable note in transcript[0]) is also readable via read_chat_file.
    const readTool = TOOLS.find((tool) => tool.name === "read_chat_file")!;
    const toolSession = new RunSession(LOCAL_USER, chat, modelInfo, [readTool]);
    t.after(() => toolSession.stop());
    const legacyRead = await toolSession.callTool("rcf-legacy", "read_chat_file", { file_id: oldPdf.id });
    assert.equal(legacyRead.isError, false, legacyRead.text);
    assert.match(legacyRead.text, /EXAMPLE BANK CARD 0000/);
  });
});
