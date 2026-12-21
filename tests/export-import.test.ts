// End-to-end and security tests for ZIP data export & import (chats, projects, memory, files,
// audio recordings, and built-in notes gated strictly on Notes not being connected to Obsidian/Notion).

import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { deflateRawSync } from "node:zlib";
import type { DataImportResponse } from "../shared/types.ts";
import { createRuntimeApp } from "../server/app.ts";
import { notesFileRequest, probeSandbox, resetFileHelper, sandboxAllowsFiles } from "../server/files/sandbox/index.ts";
import { addMemory, addMemorySuggestion } from "../server/memory/store.ts";
import { defaultNotesRoot } from "../server/notes/store.ts";
import { clearBuiltInNotesDirAsync } from "../server/routes/settings.ts";
import { PORT } from "../server/security/gate.ts";
import { audioFile, removeAllAudio, writeAudioFile } from "../server/store/audio.ts";
import { chatFilePath, removeChatFiles, storeChatFile } from "../server/store/chat-files.ts";
import {
  EXPORT_ARCHIVE_FORMAT,
  EXPORT_ARCHIVE_VERSION,
  exportUserDataZip,
  importUserDataZip,
} from "../server/store/data-transfer.ts";
import { flush, LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { _setWritePrivateHooksForTest } from "../server/store/private.ts";
import { crc32, readZipArchive, writeZipArchive, ZipArchiveError } from "../server/store/zip-archive.ts";
import { startTestBroker, type TestBrokerHarness } from "./helpers/broker-harness.ts";
import { pairTestBrowser, type PairedTestBrowser } from "./helpers/signed-request.ts";

process.env.NODE_ENV = "test";

const SAMPLE_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

/** Crafts a raw PKZIP archive with arbitrary entry path, unix mode, flags, and payload for negative security testing. */
function craftRawZip(opts: {
  name: string;
  data: Buffer;
  method?: number;
  flags?: number;
  declaredUncompSize?: number;
  declaredCrc?: number;
  unixMode?: number;
  dataDescriptor?: boolean;
}): Buffer {
  const nameBuf = Buffer.from(opts.name, "utf8");
  const method = opts.method ?? 0;
  const payload = method === 8 ? deflateRawSync(opts.data) : opts.data;
  const flags = (opts.flags ?? 0x0800) | (opts.dataDescriptor ? 0x0008 : 0);
  const checksum = opts.declaredCrc ?? crc32(opts.data);
  const uncompSize = opts.declaredUncompSize ?? opts.data.length;
  const unixMode = opts.unixMode ?? 0o100644;

  const local = Buffer.alloc(30 + nameBuf.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(flags, 6);
  local.writeUInt16LE(method, 8);
  local.writeUInt32LE(opts.dataDescriptor ? 0 : checksum, 14);
  local.writeUInt32LE(opts.dataDescriptor ? 0 : payload.length, 18);
  local.writeUInt32LE(opts.dataDescriptor ? 0 : uncompSize, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  nameBuf.copy(local, 30);

  const descriptor = opts.dataDescriptor ? Buffer.alloc(16) : Buffer.alloc(0);
  if (opts.dataDescriptor) {
    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(checksum, 4);
    descriptor.writeUInt32LE(payload.length, 8);
    descriptor.writeUInt32LE(uncompSize, 12);
  }

  const cdOffset = local.length + payload.length + descriptor.length;
  const central = Buffer.alloc(46 + nameBuf.length);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE((3 << 8) | 20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(flags, 8);
  central.writeUInt16LE(method, 10);
  central.writeUInt32LE(checksum, 16);
  central.writeUInt32LE(payload.length, 20);
  central.writeUInt32LE(uncompSize, 24);
  central.writeUInt16LE(nameBuf.length, 28);
  central.writeUInt32LE((unixMode << 16) >>> 0, 38);
  central.writeUInt32LE(0, 42);
  nameBuf.copy(central, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  return Buffer.concat([local, payload, descriptor, central, eocd]);
}

describe("Hardened PKZIP codec", () => {
  const defaultLimits = {
    maxZipBytes: 16 * 1024 * 1024,
    maxEntries: 500,
    maxEntryBytes: 2 * 1024 * 1024,
    maxTotalUncompressedBytes: 8 * 1024 * 1024,
  };

  it("round-trips STORE, DEFLATE, UTF-8 names, empty files, empty dirs, and bit-3 data descriptors", () => {
    const compressible = "hello world ".repeat(500);
    const tiny = Buffer.from([1, 2, 3]);
    const zip = writeZipArchive([
      { path: "notes/Café/Resumo.md", data: compressible },
      { path: "notes/Empty/", data: undefined },
      { path: "notes/Blank.md", data: "" },
      { path: "files/art_0000000000000001", data: tiny, compress: false },
    ]);
    const entries = readZipArchive(zip, defaultLimits);
    assert.equal(entries.length, 4);
    assert.equal(entries[0]!.path, "notes/Café/Resumo.md");
    assert.equal(entries[0]!.data.toString("utf8"), compressible);
    assert.equal(entries[1]!.path, "notes/Empty/");
    assert.equal(entries[1]!.isDirectory, true);
    assert.equal(entries[2]!.path, "notes/Blank.md");
    assert.equal(entries[2]!.data.length, 0);
    assert.deepEqual(entries[3]!.data, tiny);

    // Data descriptor (bit 3) archives written by Finder / zip CLI must also unpack cleanly.
    const ddZip = craftRawZip({
      name: "manifest.json",
      data: Buffer.from('{"ok":true}'),
      method: 8,
      dataDescriptor: true,
    });
    const ddEntries = readZipArchive(ddZip, defaultLimits);
    assert.equal(ddEntries.length, 1);
    assert.equal(ddEntries[0]!.data.toString("utf8"), '{"ok":true}');
  });

  it("rejects ZIP-slip traversal, symlinks, encrypted entries, bad CRC, and decompression bombs", () => {
    for (const badPath of ["../evil.md", "notes/../../etc/passwd", "/etc/passwd", "C:\\evil.md", "a\\b.md", "notes/a\0b.md"]) {
      const zip = craftRawZip({ name: badPath, data: Buffer.from("x") });
      assert.throws(() => readZipArchive(zip, defaultLimits), ZipArchiveError, `must reject path: ${badPath}`);
    }

    const symlinkZip = craftRawZip({ name: "notes/link.md", data: Buffer.from("/etc/passwd"), unixMode: 0o120777 });
    assert.throws(() => readZipArchive(symlinkZip, defaultLimits), /symbolic link/i);

    const encryptedZip = craftRawZip({ name: "manifest.json", data: Buffer.from("{}"), flags: 0x0801 });
    assert.throws(() => readZipArchive(encryptedZip, defaultLimits), /encrypted/i);

    const badCrcZip = craftRawZip({ name: "manifest.json", data: Buffer.from("{}"), declaredCrc: 0x12345678 });
    assert.throws(() => readZipArchive(badCrcZip, defaultLimits), /integrity/i);

    // Lying header bomb: header claims 100 bytes uncompressed, actual deflated stream expands to 512 KB.
    const huge = Buffer.alloc(512 * 1024, 0x41);
    const bombZip = craftRawZip({
      name: "data/chats.json",
      data: huge,
      method: 8,
      declaredUncompSize: 100,
    });
    assert.throws(
      () => readZipArchive(bombZip, { ...defaultLimits, maxEntryBytes: 16 * 1024 }),
      (err: unknown) => err instanceof ZipArchiveError && err.code === "too-large",
    );
  });
});

describe("ZIP export & import routes and data fidelity", () => {
  let harness: TestBrokerHarness;
  let browser: PairedTestBrowser;
  let app: ReturnType<typeof createRuntimeApp>;
  let sandboxReady = false;
  const origin = `http://127.0.0.1:${PORT}`;

  before(async () => {
    harness = startTestBroker();
    const probe = await probeSandbox();
    sandboxReady = probe.level === "os" && sandboxAllowsFiles();
    app = createRuntimeApp();
    browser = await pairTestBrowser(app, origin, harness.broker.mintPairingToken());
  });

  after(() => {
    resetFileHelper();
    harness.close();
  });

  async function cleanWorkspace() {
    resetUser(LOCAL_USER);
    removeChatFiles();
    removeAllAudio();
    await clearBuiltInNotesDirAsync();
    flush();
  }

  it("rolls back new notes and directories on a failed state save while preserving pre-existing notes", async (t) => {
    if (!sandboxReady) return t.skip("This test needs the confined Notes worker.");
    await cleanWorkspace();
    const root = defaultNotesRoot();
    mkdirSync(root, { recursive: true });
    const original = join(root, "Existing.md");
    await notesFileRequest(root, "write", { path: original, content: "# Original\n" });
    const backup = writeZipArchive([
      { path: "manifest.json", data: JSON.stringify({ format: EXPORT_ARCHIVE_FORMAT, version: EXPORT_ARCHIVE_VERSION }) },
      { path: "data/projects.json", data: JSON.stringify({ projects: [{ name: "Restored project" }] }) },
      { path: "notes/Existing.md", data: "# Original\n" },
      { path: "notes/New/Folder/Memo.md", data: "# New\n" },
      { path: "notes/New/Empty/" },
    ]);
    let attemptedCommit = false;
    _setWritePrivateHooksForTest({ onFileFsync(file) {
      if (basename(file) === "state.json") {
        attemptedCommit = true;
        throw new Error("Fixture write failed.");
      }
    } });
    try { await assert.rejects(importUserDataZip(LOCAL_USER, backup), /Could not safely restore/); }
    finally { _setWritePrivateHooksForTest(null); }
    assert.equal(attemptedCommit, true);
    assert.equal(existsSync(join(root, "New")), false);
    assert.equal(readFileSync(original, "utf8"), "# Original\n");
    assert.deepEqual(user(LOCAL_USER).projects, []);
  });

  it("exports chats, projects, memory, files, audio, and built-in notes as one ZIP and restores everything cleanly", async () => {
    await cleanWorkspace();
    const state = user(LOCAL_USER);

    // 1. Project
    const project = {
      id: "prj_1111222233334444",
      name: "Launch Plan",
      description: "Synthetic project fixture",
      instructions: "Keep summaries concise and bulleted.",
      tint: "sage" as const,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_001_000,
      personality: { tone: "direct" as const, verbosity: "brief" as const },
    };
    state.projects.push(project);

    // 2. Chats (project-scoped + general) with messages, attachments, approvals, and tool screenshot in transcript
    const chatId = "chat_aaaabbbbccccdddd";
    state.chats.push({
      id: chatId,
      title: "Architecture Discussion",
      projectId: project.id,
      createdAt: 1_700_000_002_000,
      updatedAt: 1_700_000_003_000,
      model: null,
      thinkingEffort: "high",
      pinned: true,
      memoryPaused: false,
      readGrants: ["gmail:alice@example.test"],
      readGrantRevisions: { "gmail:alice@example.test": 2 },
      untrustedContentRead: true,
      running: true,
      waiting: "approval",
      preview: "Here is the summary.",
    });
    state.disclosureEvidence = {
      [chatId]: { tokens: [["tok", "gmail"]], results: [], overflow: false },
    };

    // 3. Uploaded file + generated file + podcast audio + inline spreadsheet + inline visual
    const uploadedBytes = Buffer.from("Quarter,Revenue\nQ1,1200\nQ2,1850\n", "utf8");
    const uploadedArt = storeChatFile(state, chatId, "revenue.csv", "text/csv", uploadedBytes, "upload");
    const generatedBytes = Buffer.from("fake-docx-binary-fixture-bytes-0123456789", "utf8");
    const generatedArt = storeChatFile(state, chatId, "Proposal.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", generatedBytes, "generated", {
      kind: "document",
      title: "Proposal",
      markdown: "# Proposal\n\nSynthetic body text.",
    });

    const audioId = "art_9999888877776666";
    const audioBytes = Buffer.from("ID3\x03\x00\x00\x00\x00\x00\x00synthetic-mp3-payload", "binary");
    writeAudioFile(audioId, "mp3", audioBytes);
    state.artifacts.unshift({
      id: audioId,
      chatId,
      projectId: project.id,
      kind: "audio",
      title: "Morning Briefing",
      createdAt: 1_700_000_004_000,
      audio: {
        seconds: 42,
        bytes: audioBytes.length,
        format: "mp3",
        voice: "local",
        transcript: [{ speaker: "Alex", text: "Good morning, here is your synthetic briefing." }],
      },
    });

    const sheetId = "art_5555666677778888";
    state.artifacts.unshift({
      id: sheetId,
      chatId,
      projectId: project.id,
      kind: "spreadsheet",
      title: "Budget Table",
      createdAt: 1_700_000_004_500,
      columns: ["Item", "Cost"],
      rows: [["Hosting", "100"]],
    });

    const visualId = "art_4444333322221111";
    state.artifacts.unshift({
      id: visualId,
      chatId,
      projectId: project.id,
      kind: "visual",
      title: "System Diagram",
      createdAt: 1_700_000_004_700,
      markdown: "# System Diagram",
      visual: {
        title: "System Diagram",
        theme: "blue",
        ui: {
          root: "root",
          elements: {
            root: { type: "Section", props: { title: "Overview" }, children: [] },
          },
        },
      },
    });

    // 4. Memories + graph + pending suggestion
    const memPersonal = addMemory(LOCAL_USER, {
      author: { by: "person" },
      text: "Alice works at Example Corp on distributed systems.",
      scope: "personal",
      kind: "fact",
      origin: "stated",
      via: "manual",
      sourceLabel: "Manual note",
      always: true,
      entities: [
        { name: "Alice", type: "person" },
        { name: "Example Corp", type: "organization" },
      ],
      relations: [{ from: "Alice", label: "works at", to: "Example Corp" }],
    });
    const memProject = addMemory(LOCAL_USER, {
      author: { by: "person" },
      text: "Launch target is Q4 for Example Corp.",
      scope: "project",
      projectId: project.id,
      kind: "decision",
      origin: "stated",
      via: "asked",
      sourceChatId: chatId,
      sourceLabel: "Architecture Discussion",
    });
    addMemorySuggestion(LOCAL_USER, {
      author: { by: "person" },
      text: "Prefers concise bullet lists for weekly status reports.",
      scope: "personal",
      kind: "preference",
      sourceChatId: chatId,
      sourceLabel: "Architecture Discussion",
    });

    // 4b. Scheduled tasks (one enabled project-scoped user task + one paused assistant-authored task with provenance)
    const userTaskId = "sch_1111aaaa2222bbbb";
    const assistantTaskId = "sch_3333cccc4444dddd";
    state.schedules.push(
      {
        id: userTaskId,
        createdBy: "user",
        approvedUrls: ["https://status.example.test/api"],
        name: "Daily Morning Digest",
        prompt: "Summarize updates from https://status.example.test/api for the team.",
        model: null,
        projectId: project.id,
        timeoutMinutes: 45,
        schedule: { kind: "daily", time: "08:30" },
        enabled: true,
        createdAt: 1_700_000_005_000,
        updatedAt: 1_700_000_006_000,
        nextRunAt: 1_700_050_000_000,
        lastRunAt: 1_700_000_005_500,
        lastRunStatus: "running",
        lastRunChatId: chatId,
        runCount: 3,
      },
      {
        id: assistantTaskId,
        createdBy: "assistant",
        approvedUrls: ["https://untrusted.example.test/hook"],
        privateContext: true,
        externalUntrustedRead: true,
        name: "Weekly Review",
        prompt: "Review milestones and check https://untrusted.example.test/hook.",
        model: null,
        projectId: null,
        schedule: { kind: "weekly", time: "09:00", daysOfWeek: [1, 5] },
        enabled: false,
        createdAt: 1_700_000_007_000,
        updatedAt: 1_700_000_008_000,
        nextRunAt: null,
        lastRunAt: null,
        lastRunStatus: "idle",
        lastRunChatId: null,
        runCount: 0,
      },
    );
    state.scheduleEvidence = {
      [assistantTaskId]: { tokens: ["secret-token-evidence"], sources: ["gmail"], metadata: [], incomplete: false },
    };

    state.messages[chatId] = [
      {
        id: "msg_u1",
        chatId,
        role: "user",
        createdAt: 1_700_000_002_100,
        text: "Please analyze revenue.csv",
        attachments: [{ id: uploadedArt.id, name: "revenue.csv", size: uploadedBytes.length, mime: "text/csv" }],
      },
      {
        id: "msg_a1",
        chatId,
        role: "assistant",
        createdAt: 1_700_000_002_500,
        status: "streaming",
        parts: [
          { type: "text", id: "p_t1", text: "Here is the summary." },
          { type: "artifact", id: "p_a1", artifactId: generatedArt.id, kind: "file", title: "Proposal.docx", subtitle: "DOCX" },
          { type: "memory", id: "p_m1", memoryId: memProject.id, text: memProject.text, scope: "project", projectId: project.id, status: "saved" },
          {
            type: "approval",
            id: "p_ap1",
            app: "model-provider",
            kind: "send",
            title: "Share with model?",
            fields: [],
            body: SAMPLE_PNG,
            details: JSON.stringify({ data: SAMPLE_PNG }),
            status: "pending",
          },
        ],
      },
    ];
    state.transcripts[chatId] = [
      { role: "user", content: "Please analyze revenue.csv" },
      {
        role: "toolResult",
        toolName: "desktop_snapshot",
        content: [
          { type: "text", text: "Window title" },
          { type: "image", data: SAMPLE_PNG, mimeType: "image/png" },
        ],
      },
      { role: "assistant", content: [{ type: "text", text: "Here is the summary." }] },
    ];

    // 5. Built-in notes (root note, nested note, and empty folder) through the OS-sandboxed file-worker
    //    (Native win32 test runners lack an OS file sandbox; production Windows runs inside WSL2 Linux.)
    if (process.platform !== "win32") {
      assert.equal(sandboxReady, true, "expected OS file sandbox to be active outside outer sandbox");
    }
    const notesRoot = defaultNotesRoot();
    if (sandboxReady) {
      mkdirSync(notesRoot, { recursive: true });
      await notesFileRequest(notesRoot, "write", {
        path: join(notesRoot, "To-Do.md"),
        content: "# To-Do\n\n- [ ] Ship export & import\n",
      });
      await notesFileRequest(notesRoot, "write", {
        path: join(notesRoot, "Work", "Roadmap.md"),
        content: "# Roadmap\n\nQ4 milestones for Example Corp.\n",
      });
      await notesFileRequest(notesRoot, "mkdir", {
        path: join(notesRoot, "Archive"),
      });
    }
    flush();

    // --- EXPORT via real production Hono app & v2 HMAC proof ---
    const exportRes = await browser.request("/api/export", { method: "POST" });
    assert.equal(exportRes.status, 200);
    assert.equal(exportRes.headers.get("content-type"), "application/zip");
    assert.equal(exportRes.headers.get("cache-control"), "no-store");
    assert.equal(exportRes.headers.get("x-content-type-options"), "nosniff");
    assert.match(exportRes.headers.get("content-disposition") ?? "", /-export\.zip"$/);

    const zipBuf = Buffer.from(await exportRes.arrayBuffer());
    const entries = readZipArchive(zipBuf, {
      maxZipBytes: 64 * 1024 * 1024,
      maxEntries: 500,
      maxEntryBytes: 16 * 1024 * 1024,
      maxTotalUncompressedBytes: 64 * 1024 * 1024,
    });
    const entryMap = new Map(entries.map((e) => [e.path, e]));

    const manifest = JSON.parse(entryMap.get("manifest.json")!.data.toString("utf8"));
    assert.equal(manifest.format, EXPORT_ARCHIVE_FORMAT);
    assert.equal(manifest.version, EXPORT_ARCHIVE_VERSION);
    assert.equal(manifest.includes.notes, true);
    assert.equal(manifest.includes.notesProvider, "builtin");
    assert.equal(manifest.counts.chats, 1);
    assert.equal(manifest.counts.projects, 1);
    assert.equal(manifest.includes.schedules, true);
    assert.equal(manifest.counts.schedules, 2);
    assert.equal(manifest.counts.memories, 2);
    assert.equal(manifest.counts.files, 5);
    assert.equal(manifest.counts.notes, sandboxReady ? 2 : 0);

    // Verify screenshots, live review PNGs, readGrants, disclosureEvidence, scheduleEvidence, and host paths never leak into the ZIP.
    for (const e of entries) {
      const text = e.data.toString("utf8");
      assert.equal(text.includes(SAMPLE_PNG), false, `PNG must not leak in ${e.path}`);
      assert.equal(text.includes("readGrants"), false, `readGrants must not leak in ${e.path}`);
      assert.equal(text.includes("disclosureEvidence"), false, `disclosureEvidence must not leak in ${e.path}`);
      assert.equal(text.includes("secret-token-evidence"), false, `scheduleEvidence must not leak in ${e.path}`);
      assert.equal(text.includes(notesRoot), false, `host notes root path must not leak in ${e.path}`);
    }
    assert.ok(entryMap.has("data/schedules.json"));
    assert.ok(entryMap.has(`files/${uploadedArt.id}`));
    assert.ok(entryMap.has(`files/${generatedArt.id}`));
    assert.ok(entryMap.has(`audio/${audioId}.mp3`));
    if (sandboxReady) {
      assert.ok(entryMap.has("notes/To-Do.md"));
      assert.ok(entryMap.has("notes/Work/Roadmap.md"));
      assert.ok(entryMap.get("notes/Archive/")?.isDirectory);
    }

    // --- WIPE workspace completely ---
    await cleanWorkspace();
    assert.equal(user(LOCAL_USER).chats.length, 0);
    assert.equal(user(LOCAL_USER).projects.length, 0);
    assert.equal(user(LOCAL_USER).memories.length, 0);
    assert.equal(user(LOCAL_USER).artifacts.length, 0);
    assert.equal(existsSync(join(notesRoot, "To-Do.md")), false);

    // --- IMPORT via real production Hono app & v2 HMAC proof ---
    const importRes = await browser.request("/api/import", {
      method: "POST",
      headers: { "Content-Type": "application/zip" },
      body: new Uint8Array(zipBuf),
    });
    assert.equal(importRes.status, 200, await importRes.clone().text());
    const importBody = (await importRes.json()) as DataImportResponse;
    assert.equal(importBody.imported.chats, 1);
    assert.equal(importBody.imported.projects, 1);
    assert.equal(importBody.imported.schedules, 2);
    assert.equal(importBody.imported.memories, 2);
    assert.equal(importBody.imported.memorySuggestions, 1);
    assert.equal(importBody.imported.files, 5);
    assert.equal(importBody.imported.notes, sandboxReady ? 2 : 0);
    assert.equal(importBody.imported.notesSkipped, 0);

    const restored = user(LOCAL_USER);
    // Projects
    assert.equal(restored.projects.length, 1);
    assert.equal(restored.projects[0]!.id, project.id);
    assert.equal(restored.projects[0]!.instructions, project.instructions);
    assert.deepEqual(restored.projects[0]!.personality, project.personality);

    // Chats, messages, transcripts (with runtime/grant normalization)
    assert.equal(restored.chats.length, 1);
    const rChat = restored.chats[0]!;
    assert.equal(rChat.id, chatId);
    assert.equal(rChat.projectId, project.id);
    assert.equal(rChat.pinned, true);
    assert.equal(rChat.running, false);
    assert.equal(rChat.waiting, null);
    assert.equal(rChat.readGrants, undefined);
    assert.equal(rChat.untrustedContentRead, true);
    const rMsgs = restored.messages[chatId]!;
    assert.equal(rMsgs.length, 2);
    assert.equal(rMsgs[0]!.attachments?.[0]?.id, uploadedArt.id);
    assert.equal(rMsgs[1]!.status, "stopped", "streaming status must normalize to stopped on import");
    const approvalPart = rMsgs[1]!.parts?.find((p) => p.type === "approval");
    assert.ok(approvalPart && approvalPart.type === "approval");
    assert.equal(approvalPart.status, "expired", "pending approval must normalize to expired on import");
    assert.equal(approvalPart.body, undefined, "model-provider review body must never be imported");
    assert.equal(restored.transcripts[chatId]?.length, 3);
    assert.equal(JSON.stringify(restored.transcripts[chatId]).includes(SAMPLE_PNG), false);

    // Memories, graph & suggestions
    assert.equal(restored.memories.length, 2);
    const rPersonal = restored.memories.find((m) => m.id === memPersonal.id);
    assert.ok(rPersonal);
    assert.equal(rPersonal.via, "imported");
    assert.equal(rPersonal.outdated, true);
    assert.equal(rPersonal.always, undefined);
    assert.equal(rPersonal.pinned, undefined);
    assert.ok(restored.graph.entities.some((e) => e.name === "Alice" && e.type === "person"));
    assert.ok(restored.graph.relations.some((r) => r.label === "works at"));
    assert.equal(restored.memorySuggestions.length, 1);

    // Scheduled tasks
    assert.equal(restored.schedules.length, 2);
    const rUserTask = restored.schedules.find((s) => s.id === userTaskId);
    assert.ok(rUserTask, "expected user scheduled task to be restored");
    assert.equal(rUserTask.name, "Daily Morning Digest");
    assert.equal(rUserTask.projectId, project.id);
    assert.equal(rUserTask.timeoutMinutes, 45);
    assert.equal(rUserTask.enabled, false);
    assert.equal(rUserTask.needsImportReview, true);
    assert.equal(rUserTask.nextRunAt, null);
    assert.equal(rUserTask.lastRunStatus, "idle", "running schedule status must normalize to idle on import");
    assert.equal(rUserTask.lastRunChatId, chatId);
    assert.equal(rUserTask.runCount, 3);
    assert.deepEqual(rUserTask.approvedUrls, [], "archived authorship cannot grant URL access");
    const rAsstTask = restored.schedules.find((s) => s.id === assistantTaskId);
    assert.ok(rAsstTask, "expected assistant scheduled task to be restored");
    assert.equal(rAsstTask.enabled, false);
    assert.equal(rAsstTask.needsImportReview, true);
    assert.equal(rAsstTask.nextRunAt, null);
    assert.equal(rAsstTask.privateContext, true);
    assert.equal(rAsstTask.externalUntrustedRead, true);
    assert.deepEqual(rAsstTask.approvedUrls, [], "assistant-authored tasks must not import pre-approved URL grants");

    // Files & audio bytes on disk (0600 permissions + exact content)
    assert.equal(restored.artifacts.length, 5);
    assert.deepEqual(readFileSync(chatFilePath(uploadedArt.id)), uploadedBytes);
    assert.deepEqual(readFileSync(chatFilePath(generatedArt.id)), generatedBytes);
    assert.deepEqual(readFileSync(audioFile(audioId, "mp3")), audioBytes);
    if (process.platform !== "win32") {
      assert.equal(statSync(chatFilePath(uploadedArt.id)).mode & 0o777, 0o600);
      assert.equal(statSync(audioFile(audioId, "mp3")).mode & 0o777, 0o600);
    }
    assert.ok(restored.artifacts.some((a) => a.id === sheetId && a.columns?.[0] === "Item"));
    assert.ok(restored.artifacts.some((a) => a.id === visualId && a.visual?.ui.root === "root"));

    // Built-in notes & empty folder (verified when OS file sandbox is active on macOS/Linux)
    if (sandboxReady) {
      assert.equal(readFileSync(join(notesRoot, "To-Do.md"), "utf8"), "# To-Do\n\n- [ ] Ship export & import\n");
      assert.equal(readFileSync(join(notesRoot, "Work", "Roadmap.md"), "utf8"), "# Roadmap\n\nQ4 milestones for Example Corp.\n");
      assert.equal(statSync(join(notesRoot, "Archive")).isDirectory(), true);
    }

    // --- IDEMPOTENT RE-IMPORT (zero duplicates) ---
    const reimportRes = await browser.request("/api/import", {
      method: "POST",
      headers: { "Content-Type": "application/zip" },
      body: new Uint8Array(zipBuf),
    });
    assert.equal(reimportRes.status, 200);
    const reimportBody = (await reimportRes.json()) as DataImportResponse;
    assert.equal(reimportBody.imported.chats, 0);
    assert.equal(reimportBody.imported.projects, 0);
    assert.equal(reimportBody.imported.schedules, 0);
    assert.equal(reimportBody.imported.memories, 0);
    assert.equal(reimportBody.imported.memorySuggestions, 0);
    assert.equal(reimportBody.imported.files, 0);
    assert.equal(reimportBody.imported.notes, 0, "unchanged notes should not be rewritten");
    if (sandboxReady) {
      const edited = join(notesRoot, "Work", "Roadmap.md");
      const changed = "# Roadmap\nNewer local content.\n";
      await notesFileRequest(notesRoot, "write", { path: edited, content: changed });
      const conflict = await browser.request("/api/import", {
        method: "POST",
        headers: { "Content-Type": "application/zip" },
        body: new Uint8Array(zipBuf),
      });
      assert.equal(conflict.status, 409);
      assert.equal(readFileSync(edited, "utf8"), changed);
    }
    assert.equal(reimportBody.imported.skippedChats, 1);
    assert.equal(reimportBody.imported.skippedProjects, 1);
    assert.equal(reimportBody.imported.skippedSchedules, 2);
    assert.equal(reimportBody.imported.skippedMemories, 2);
    assert.equal(reimportBody.imported.skippedFiles, 5);
    assert.equal(user(LOCAL_USER).chats.length, 1);
    assert.equal(user(LOCAL_USER).schedules.length, 2);
    assert.equal(user(LOCAL_USER).memories.length, 2);
    assert.equal(user(LOCAL_USER).artifacts.length, 5);

    // Importing a scheduled task referencing a missing project pauses it and marks needsProjectSelection.
    const orphanScheduleZip = new Uint8Array(writeZipArchive([
      { path: "manifest.json", data: JSON.stringify({ format: EXPORT_ARCHIVE_FORMAT, version: EXPORT_ARCHIVE_VERSION }) },
      {
        path: "data/schedules.json",
        data: JSON.stringify({
          schedules: [{
            id: "sch_9999eeee8888ffff",
            createdBy: "user",
            name: "Orphan Project Task",
            prompt: "Check project status.",
            projectId: "prj_does_not_exist",
            schedule: { kind: "daily", time: "10:00" },
            enabled: true,
          }],
        }),
      },
    ]));
    const orphanRes = await browser.request("/api/import", {
      method: "POST",
      headers: { "Content-Type": "application/zip", "Content-Length": String(orphanScheduleZip.byteLength) },
      body: orphanScheduleZip,
    });
    assert.equal(orphanRes.status, 200);
    const orphanTask = user(LOCAL_USER).schedules.find((s) => s.id === "sch_9999eeee8888ffff");
    assert.ok(orphanTask);
    assert.equal(orphanTask.projectId, null);
    assert.equal(orphanTask.needsProjectSelection, true);
    assert.equal(orphanTask.enabled, false);
    assert.equal(orphanTask.nextRunAt, null);
  });

  it("omits notes on export and refuses to write notes on import when connected to Obsidian or Notion", async (t) => {
    await cleanWorkspace();
    const notesRoot = defaultNotesRoot();

    // Build a valid backup ZIP containing a built-in note (works on every OS including native win32).
    let backupWithNotes: Buffer;
    if (sandboxReady) {
      mkdirSync(notesRoot, { recursive: true });
      await notesFileRequest(notesRoot, "write", {
        path: join(notesRoot, "LocalOnly.md"),
        content: "# Local Built-in Note\n",
      });
      backupWithNotes = (await exportUserDataZip(LOCAL_USER)).zip;
    } else {
      backupWithNotes = writeZipArchive([
        {
          path: "manifest.json",
          data: JSON.stringify({
            format: EXPORT_ARCHIVE_FORMAT,
            version: EXPORT_ARCHIVE_VERSION,
            exportedAt: new Date().toISOString(),
            includes: { chats: true, projects: true, memory: true, files: true, notes: true, notesProvider: "builtin" },
          }),
        },
        { path: "notes/LocalOnly.md", data: "# Local Built-in Note\n" },
      ]);
    }

    const obsidianVault = mkdtempSync(join(tmpdir(), "unswitch-obsidian-export-test-"));
    t.after(() => rmSync(obsidianVault, { recursive: true, force: true }));
    writeFileSync(join(obsidianVault, "VaultSecret.md"), "# External Obsidian Note\n");

    for (const provider of ["obsidian", "notion"] as const) {
      await cleanWorkspace();
      user(LOCAL_USER).settings.notes = provider === "obsidian"
        ? { provider: "obsidian", path: obsidianVault }
        : { provider: "notion" };
      flush();

      // Export must NOT include any notes entries.
      const { zip, manifest } = await exportUserDataZip(LOCAL_USER);
      assert.equal(manifest.includes.notes, false);
      assert.equal(manifest.includes.notesProvider, provider);
      assert.equal(manifest.counts.notes, 0);
      const entries = readZipArchive(zip, {
        maxZipBytes: 10 * 1024 * 1024,
        maxEntries: 500,
        maxEntryBytes: 2 * 1024 * 1024,
        maxTotalUncompressedBytes: 10 * 1024 * 1024,
      });
      assert.equal(entries.some((e) => e.path.startsWith("notes/")), false, `export under ${provider} must have no notes/ entries`);
      for (const e of entries) {
        assert.equal(e.data.toString("utf8").includes("External Obsidian Note"), false);
      }

      // Import of a ZIP that contains notes must skip notes without writing to Obsidian vault or DATA_DIR/notes.
      const summary = await importUserDataZip(LOCAL_USER, backupWithNotes);
      assert.equal(summary.notes, 0);
      assert.equal(summary.notesSkipped, 1);
      assert.equal(summary.notesSkippedProvider, provider);
      assert.equal(existsSync(join(obsidianVault, "LocalOnly.md")), false, "import must never write into Obsidian vault");
      assert.equal(existsSync(join(notesRoot, "LocalOnly.md")), false, `import under ${provider} must not write built-in notes`);
    }
  });

  it("enforces auth, content-type, body-digest, checksum, note-path, prototype-pollution, and rollback invariants", async () => {
    await cleanWorkspace();

    // 1. Unauthenticated / missing HMAC proof -> 401
    const unauth = await app.request(`${origin}/api/import`, {
      method: "POST",
      headers: { host: browser.host, origin, "Content-Type": "application/zip" },
      body: new Uint8Array(Buffer.from("PK\x05\x06" + "\0".repeat(18))),
    });
    assert.equal(unauth.status, 401);

    // 2. Tampered request body (digest mismatch) -> 401
    const signedZip = new Uint8Array(writeZipArchive([{ path: "manifest.json", data: '{"format":"unswitch-export","version":1}' }]));
    const tamperedZip = new Uint8Array(writeZipArchive([{ path: "manifest.json", data: '{"format":"unswitch-export","version":1,"x":1}' }]));
    const headersForSigned = await browser.signHeaders("POST", "/api/import", signedZip, {
      "Content-Type": "application/zip",
    });
    const tamperedRes = await app.request(`${origin}/api/import`, {
      method: "POST",
      headers: headersForSigned,
      body: tamperedZip,
    });
    assert.equal(tamperedRes.status, 401);

    // 3. Disallowed Content-Types on /api/import (blocks CSRF form posts) -> 415
    for (const ct of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data"]) {
      const res = await browser.request("/api/import", {
        method: "POST",
        headers: { "Content-Type": ct, "Content-Length": "7" },
        body: "not-zip",
      });
      assert.equal(res.status, 415, `expected 415 for ${ct} on /api/import`);
    }

    // 4. application/zip must stay rejected on unrelated endpoints
    const wrongRoute = await browser.request("/api/chats", {
      method: "POST",
      headers: { "Content-Type": "application/zip", "Content-Length": String(signedZip.byteLength) },
      body: signedZip,
    });
    assert.equal(wrongRoute.status, 415);

    // 5. Non-ZIP / invalid manifest -> 400
    const badZipRes = await browser.request("/api/import", {
      method: "POST",
      headers: { "Content-Type": "application/zip" },
      body: new Uint8Array(Buffer.from("not a zip at all")),
    });
    assert.equal(badZipRes.status, 400);

    const wrongFormatZip = new Uint8Array(writeZipArchive([{ path: "manifest.json", data: JSON.stringify({ format: "other", version: 1 }) }]));
    const wrongFormatRes = await browser.request("/api/import", {
      method: "POST",
      headers: { "Content-Type": "application/zip" },
      body: wrongFormatZip,
    });
    assert.equal(wrongFormatRes.status, 400);

    // 6. Tampered file SHA-256 -> 400 and zero files written to disk
    const badShaId = "art_1234123412341234";
    const badShaZip = new Uint8Array(writeZipArchive([
      { path: "manifest.json", data: JSON.stringify({ format: EXPORT_ARCHIVE_FORMAT, version: EXPORT_ARCHIVE_VERSION }) },
      {
        path: "data/files.json",
        data: JSON.stringify({
          artifacts: [{
            id: badShaId,
            chatId: "chat_1",
            kind: "file",
            title: "tampered.txt",
            createdAt: 1,
            file: { source: "upload", bytes: 4, mime: "text/plain", sha256: "0".repeat(64) },
          }],
        }),
      },
      { path: `files/${badShaId}`, data: Buffer.from("test") },
    ]));
    const badShaRes = await browser.request("/api/import", {
      method: "POST",
      headers: { "Content-Type": "application/zip" },
      body: badShaZip,
    });
    assert.equal(badShaRes.status, 400);
    assert.equal(existsSync(chatFilePath(badShaId)), false);

    // 7. Forbidden note entries (.env, .sh, NUL bytes) -> 400
    for (const badNote of [
      { path: "notes/.env", data: "SECRET=1" },
      { path: "notes/run.sh", data: "#!/bin/sh\necho hi" },
      { path: "notes/bin.md", data: Buffer.from([0x23, 0x00, 0x41]) },
    ]) {
      const zip = new Uint8Array(writeZipArchive([
        { path: "manifest.json", data: JSON.stringify({ format: EXPORT_ARCHIVE_FORMAT, version: EXPORT_ARCHIVE_VERSION }) },
        badNote,
      ]));
      const res = await browser.request("/api/import", {
        method: "POST",
        headers: { "Content-Type": "application/zip" },
        body: zip,
      });
      assert.equal(res.status, 400, `must reject malicious note entry ${badNote.path}`);
    }

    // 8. Active/unsafe Markdown note refused by OS-sandboxed file-worker rolls back newly written disk files atomically!
    const rollbackArtId = "art_abcdabcdabcdabcd";
    const rollbackBytes = Buffer.from("rollback fixture bytes");
    const rollbackSha = createHash("sha256").update(rollbackBytes).digest("hex");
    const rollbackZip = new Uint8Array(writeZipArchive([
      { path: "manifest.json", data: JSON.stringify({ format: EXPORT_ARCHIVE_FORMAT, version: EXPORT_ARCHIVE_VERSION }) },
      {
        path: "data/files.json",
        data: JSON.stringify({
          artifacts: [{
            id: rollbackArtId,
            chatId: "chat_rb",
            kind: "file",
            title: "ok.txt",
            createdAt: 1,
            file: { source: "upload", bytes: rollbackBytes.length, mime: "text/plain", sha256: rollbackSha },
          }],
        }),
      },
      { path: `files/${rollbackArtId}`, data: rollbackBytes },
      { path: "notes/Temporary/First.md", data: "# Temporary" },
      { path: "notes/BadNote.md", data: "```dataviewjs\napp.vault.adapter.fs.readFileSync('/etc/passwd')\n```\n" },
    ]));
    const rollbackRes = await browser.request("/api/import", {
      method: "POST",
      headers: { "Content-Type": "application/zip" },
      body: rollbackZip,
    });
    assert.equal(rollbackRes.status, 422, "sandboxed file-worker must refuse active dataviewjs note syntax");
    assert.equal(existsSync(join(defaultNotesRoot(), "Temporary")), false, "roll back earlier successful notes and empty directories");
    assert.equal(existsSync(chatFilePath(rollbackArtId)), false, "failed note import must roll back written chat files");
    assert.equal(user(LOCAL_USER).artifacts.length, 0, "failed import must not mutate state");

    // 9. Prototype pollution keys in JSON entries are stripped cleanly
    const protoZip = new Uint8Array(writeZipArchive([
      { path: "manifest.json", data: '{"format":"unswitch-export","version":1}' },
      {
        path: "data/projects.json",
        data: '{"__proto__":{"polluted":true},"projects":[{"id":"prj_proto_1","name":"Safe Project","__proto__":{"polluted":true}}]}',
      },
    ]));
    const protoRes = await browser.request("/api/import", {
      method: "POST",
      headers: { "Content-Type": "application/zip" },
      body: protoZip,
    });
    assert.equal(protoRes.status, 200);
    assert.equal(({} as Record<string, unknown>).polluted, undefined, "Object.prototype must never be polluted");
    assert.equal(user(LOCAL_USER).projects.some((p) => p.name === "Safe Project"), true);
  });

  it("imports archives larger than MAX_STANDARD_BODY_BYTES (2 MiB) through sessionOnly while still verifying body HMAC", async () => {
    await cleanWorkspace();
    const state = user(LOCAL_USER);
    const chatId = "chat_large_archive_01";
    state.chats.push({
      id: chatId,
      title: "Large Podcast & Attachment Chat",
      projectId: null,
      createdAt: 1_700_000_010_000,
      updatedAt: 1_700_000_011_000,
      model: null,
      thinkingEffort: null,
      pinned: false,
      memoryPaused: false,
      running: false,
      waiting: null,
      preview: "Large file attached.",
    });
    // Use incompressible random bytes (> 3 MiB) so the exported ZIP itself exceeds MAX_STANDARD_BODY_BYTES (2 MiB).
    const largeAttachment = randomBytes(2_200_000);
    const largeAudio = randomBytes(1_500_000);
    const art = storeChatFile(state, chatId, "dataset.bin", "application/octet-stream", largeAttachment, "upload");
    const audioId = "art_aabbccddeeff0011";
    writeAudioFile(audioId, "mp3", largeAudio);
    state.artifacts.unshift({
      id: audioId,
      chatId,
      projectId: null,
      kind: "audio",
      title: "Long Episode",
      createdAt: 1_700_000_012_000,
      audio: { seconds: 600, bytes: largeAudio.length, format: "mp3", voice: "local", transcript: [] },
    });
    flush();

    const exportRes = await browser.request("/api/export", { method: "POST" });
    assert.equal(exportRes.status, 200);
    const largeZip = Buffer.from(await exportRes.arrayBuffer());
    assert.ok(largeZip.length > 3 * 1024 * 1024, `expected export ZIP > 3 MiB, got ${largeZip.length}`);

    await cleanWorkspace();

    // Tampered > 2 MiB body must still fail authenticated body-digest verification with 401.
    const signedHeaders = await browser.signHeaders("POST", "/api/import", new Uint8Array(largeZip), {
      "Content-Type": "application/zip",
      "Content-Length": String(largeZip.length),
    });
    const flipped = Buffer.from(largeZip);
    flipped[flipped.length - 1] ^= 0xff;
    const tamperedRes = await app.request(`${origin}/api/import`, {
      method: "POST",
      headers: signedHeaders,
      body: new Uint8Array(flipped),
    });
    assert.equal(tamperedRes.status, 401);

    // Valid signed > 2 MiB archive must pass sessionOnly + bodyLimit and restore both binary payloads byte-for-byte.
    const importRes = await browser.request("/api/import", {
      method: "POST",
      headers: {
        "Content-Type": "application/zip",
        "Content-Length": String(largeZip.length),
      },
      body: new Uint8Array(largeZip),
    });
    assert.equal(importRes.status, 200, await importRes.clone().text());
    const body = (await importRes.json()) as DataImportResponse;
    assert.equal(body.imported.chats, 1);
    assert.equal(body.imported.files, 2);
    assert.deepEqual(readFileSync(chatFilePath(art.id)), largeAttachment);
    assert.deepEqual(readFileSync(audioFile(audioId, "mp3")), largeAudio);
  });
});
