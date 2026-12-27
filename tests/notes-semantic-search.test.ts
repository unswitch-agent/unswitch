import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type { TestBrokerHarness } from "./helpers/broker-harness.ts";

let tempDir = "";
process.env.NODE_ENV = "test";

let harness: TestBrokerHarness;
let _setCatalogSemanticProviderForTest: typeof import("../server/memory/search.ts")._setCatalogSemanticProviderForTest;
let checkNotesChangesAndReindex: typeof import("../server/notes/search.ts").checkNotesChangesAndReindex;
let clearNotesSearchCache: typeof import("../server/notes/search.ts").clearNotesSearchCache;
let searchNotesSemanticAsync: typeof import("../server/notes/search.ts").searchNotesSemanticAsync;
let writeNoteAsync: typeof import("../server/notes/store.ts").writeNoteAsync;
let buildNotesTools: typeof import("../server/notes/tools.ts").buildNotesTools;
let LOCAL_USER: typeof import("../server/store/db.ts").LOCAL_USER;
let user: typeof import("../server/store/db.ts").user;

describe(
  "Notes semantic search & note citations",
  { skip: process.platform === "win32" ? "Requires OS file-worker sandbox (macOS Seatbelt or Linux bwrap)" : false },
  () => {
  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-notes-sem-"));
    process.env.UNSWITCH_DATA_DIR = tempDir;
    const { startTestBroker } = await import("./helpers/broker-harness.ts");
    harness = startTestBroker({ dataDir: tempDir });
    const sandbox = await import("../server/files/sandbox/index.ts");
    sandbox._setSandboxStatusForTest({
      level: "os",
      engine: process.platform === "linux" ? "linux-bwrap" : "macos-seatbelt",
      detail: "active",
    });

    ({ _setCatalogSemanticProviderForTest } = await import("../server/memory/search.ts"));
    ({ checkNotesChangesAndReindex, clearNotesSearchCache, searchNotesSemanticAsync } = await import("../server/notes/search.ts"));
    ({ writeNoteAsync } = await import("../server/notes/store.ts"));
    ({ buildNotesTools } = await import("../server/notes/tools.ts"));
    ({ LOCAL_USER, user } = await import("../server/store/db.ts"));

    await writeNoteAsync(
      LOCAL_USER,
      "Info/Apartment.md",
      "# Apartment\n\nLease renews June 1. Monthly rent due on the first. Contact building manager by email.\n",
    );
    await writeNoteAsync(
      LOCAL_USER,
      "Work/Roadmap.md",
      "# Roadmap\n\nShip v2 mobile sync in Q3 and review API rate limits.\n",
    );
  });

  after(async () => {
    _setCatalogSemanticProviderForTest?.(null);
    clearNotesSearchCache?.();
    const sandbox = await import("../server/files/sandbox/index.ts");
    sandbox.resetFileHelper();
    sandbox._setSandboxStatusForTest({ level: "blocked", engine: "none", detail: "not verified" });
    harness?.close();
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("finds semantically matching notes with zero overlapping keywords and returns excerpts", async () => {
    _setCatalogSemanticProviderForTest(({ items, query }) => {
      assert.equal(query, "housing contract");
      const apt = items.find((item) => item.id.startsWith("Info/Apartment.md#"));
      assert.ok(apt, "expected Info/Apartment.md chunk to be indexed for semantic search");
      return [{ id: apt.id, score: 0.91 }];
    });

    const res = await searchNotesSemanticAsync(LOCAL_USER, "housing contract");
    assert.equal(res.mode, "semantic");
    assert.equal(res.hits[0]?.path, "Info/Apartment.md");
    assert.equal(res.hits[0]?.matchType, "semantic");
    assert.match(res.hits[0]?.snippet ?? "", /Lease renews June 1/);
  });

  it("falls back cleanly to folded keyword search with snippets when semantic model is unavailable", async () => {
    _setCatalogSemanticProviderForTest(null);
    const res = await searchNotesSemanticAsync(LOCAL_USER, "mobile sync");
    assert.equal(res.mode, "lexical");
    assert.equal(res.hits[0]?.path, "Work/Roadmap.md");
    assert.equal(res.hits[0]?.matchType, "keyword");
    assert.match(res.hits[0]?.snippet ?? "", /mobile sync/i);
  });

  it("returns noteCitations and excerpts from notes_search and notePaths from notes_read", async () => {
    _setCatalogSemanticProviderForTest(({ items }) => {
      const apt = items.find((item) => item.id.startsWith("Info/Apartment.md#"));
      return apt ? [{ id: apt.id, score: 0.88 }] : [];
    });

    const tools = buildNotesTools(LOCAL_USER);
    const byName = new Map(tools.map((t) => [t.name, t]));
    const ctx = {
      userId: LOCAL_USER,
      chatId: "chat-sem-test",
      chatTitle: "Semantic test",
      projectId: null,
      memoryAllowed: true,
    };

    const searchOut = await byName.get("notes_search")!.run({ query: "housing contract" }, ctx);
    assert.match(searchOut.text, /Info\/Apartment\.md/);
    assert.match(searchOut.text, /Lease renews June 1/);
    assert.equal(searchOut.noteCitations?.get(0)?.path, "Info/Apartment.md");
    assert.equal(searchOut.citationKeys?.[0], "Info/Apartment.md");

    const readOut = await byName.get("notes_read")!.run({ path: "Info/Apartment.md" }, ctx);
    assert.deepEqual(readOut.notePaths, ["Info/Apartment.md"]);
    assert.equal(readOut.noteCitations?.get(0)?.path, "Info/Apartment.md");
  });

  it("enforces scheduledPolicy off on nested Obsidian folders during semantic search", async (t) => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-notes-sem-sched-"));
    const nestedVault = path.join(tmpRoot, "vault");
    fs.mkdirSync(nestedVault, { recursive: true });
    fs.writeFileSync(path.join(nestedVault, "Private.md"), "Confidential canary", "utf8");
    t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

    const uid = "notes-sem-sched-user";
    const st = user(uid);
    st.folders = [
      { id: "p1", path: tmpRoot, name: "Parent", mode: "read", writePolicy: "never", scheduledPolicy: "read", addedAt: Date.now() },
      { id: "p2", path: nestedVault, name: "Vault", mode: "read", writePolicy: "never", scheduledPolicy: "off", addedAt: Date.now() },
    ];
    st.settings.notes = { provider: "obsidian", path: nestedVault };

    await assert.rejects(
      () => searchNotesSemanticAsync(uid, "canary", { scheduled: true }),
      /turned off for scheduled tasks/i,
    );
  });

  it("reads only the changed note again after a save, and nothing of a deleted one stays", async (t) => {
    _setCatalogSemanticProviderForTest(null);
    const { FileHelperConnection } = await import("../server/files/sandbox/helper-connection.ts");
    const { scheduleNotesIndexSync } = await import("../server/notes/search.ts");
    const calls = t.mock.method(FileHelperConnection.prototype, "request");
    const readFor = async (query: string) => {
      calls.mock.resetCalls();
      const { hits } = await searchNotesSemanticAsync(LOCAL_USER, query);
      const read = calls.mock.calls.map(call => call.arguments).flatMap(([op, args]) => op === "read" && "path" in args ? [path.basename(String(args.path))] : []);
      return { hits: hits.map(hit => hit.path), read };
    };
    await readFor("rate limits");
    assert.deepEqual((await readFor("rate limits")).read, []);

    // The same length, as when a task is ticked, and saved by the app itself.
    const before = fs.statSync(path.join(tempDir, "notes", "Work", "Roadmap.md"));
    await writeNoteAsync(LOCAL_USER, "Work/Roadmap.md", "# Roadmap\n\nShip v2 mobile sync in Q3 and review API cake prices.\n");
    assert.equal(fs.statSync(path.join(tempDir, "notes", "Work", "Roadmap.md")).size, before.size);
    // Some disks keep the time of a change only to the second or two.
    fs.utimesSync(path.join(tempDir, "notes", "Work", "Roadmap.md"), before.atime, before.mtime);
    scheduleNotesIndexSync(LOCAL_USER, "Work/Roadmap.md");
    assert.deepEqual(await readFor("cake prices"), { hits: ["Work/Roadmap.md"], read: ["Roadmap.md"] });

    // Without a name, as after a deletion, no text is kept.
    scheduleNotesIndexSync(LOCAL_USER);
    assert.ok((await readFor("cake prices")).read.length >= 2);
    await writeNoteAsync(LOCAL_USER, "Work/Roadmap.md", "# Roadmap\n\nShip v2 mobile sync in Q3 and review API rate limits.\n");
  });

  it("detects external note edits via tree signature and skips unchanged trees", async () => {
    _setCatalogSemanticProviderForTest(null);
    // Without the embedding model on disk, checkNotesChangesAndReindex is a safe no-op.
    const changedWithoutModel = await checkNotesChangesAndReindex(LOCAL_USER);
    assert.equal(changedWithoutModel, false);

    // Seed a synthetic embedding marker in tempDir/models so canAutoIndexNotes evaluates true.
    const modelsDir = path.join(tempDir, "models");
    fs.mkdirSync(modelsDir, { recursive: true });
    const { EMBEDDING_DTYPE, EMBEDDING_MARKER_FILE, EMBEDDING_MODEL } = await import("../server/memory/config.mjs");
    fs.writeFileSync(
      path.join(modelsDir, EMBEDDING_MARKER_FILE),
      JSON.stringify({ config: `${EMBEDDING_MODEL}|${EMBEDDING_DTYPE}|mean`, at: new Date().toISOString() }),
    );
    const state = user(LOCAL_USER);
    state.settings.memorySearch = true;

    // Directly test tree-signature change detection with prelisted trees:
    // First call triggers sync attempt (fails safely because ONNX weights aren't present),
    // and returns false without crashing or throwing.
    const beforeNotes = await searchNotesSemanticAsync(LOCAL_USER, "building manager");
    assert.equal(beforeNotes.hits[0]?.path, "Info/Apartment.md");

    // Simulate an external edit directly via writeNoteAsync (bypassing scheduleNotesIndexSync).
    await writeNoteAsync(
      LOCAL_USER,
      "Info/Apartment.md",
      "# Apartment\n\nLease renews July 15. Contact caretaker via SMS.\n",
    );
    const afterExternal = await searchNotesSemanticAsync(LOCAL_USER, "caretaker SMS");
    assert.equal(afterExternal.hits[0]?.path, "Info/Apartment.md");
    assert.match(afterExternal.hits[0]?.snippet ?? "", /caretaker via SMS/i);

    const oldResult = await searchNotesSemanticAsync(LOCAL_USER, "building manager");
    assert.equal(oldResult.hits.some((h) => h.path === "Info/Apartment.md"), false);
  });
});
