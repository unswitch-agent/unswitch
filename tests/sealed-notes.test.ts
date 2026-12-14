import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { _setSandboxStatusForTest, notesFileRequest, resetFileHelper } from "../server/files/sandbox/index.ts";
import { migrateBuiltInNotes, verifyBuiltInNotes } from "../server/notes/migration.ts";
import { createNoteFolderAsync, defaultNotesRoot, deleteNoteEntryAsync, getNotesWorkspaceAsync, readNoteAsync, renameNoteEntryAsync, searchNotesAsync, writeNoteAsync } from "../server/notes/store.ts";
import { collectBuiltInNotesForExport, NoteRestore } from "../server/store/data-transfer-notes.ts";
import { DATA_DIR, LOCAL_USER, user } from "../server/store/db.ts";
import { setSealingKey } from "../server/store/sealed.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

const key = Buffer.alloc(32, 123);
const note = "Different private contents.\r\n";
const folder = "Private research";
const name = "Unreleased ideas.md";
function fixture() {
  const source = mkdtempSync(join(tmpdir(), "unswitch-private-notes-"));
  const root = join(source, "notes");
  mkdirSync(join(root, folder, "Empty"), { recursive: true });
  writeFileSync(join(root, folder, name), note);
  return source;
}

function assertEncrypted(root: string) {
  for (const file of readdirSync(root)) {
    assert.match(file, /^(?:tree|[a-f0-9]{32})\.enc$/);
    const bytes = readFileSync(join(root, file));
    assert.equal(bytes.subarray(0, 4).toString(), "USW2");
    for (const value of [folder, name, "Different private contents", "private change"]) assert.ok(!bytes.includes(value));
  }
}

test("migration rejects links, unknown content, mounted vaults and existing staging files without modifying the source", t => {
  const source = fixture();
  const target = mkdtempSync(join(tmpdir(), "unswitch-notes-stage-"));
  setSealingKey(key);
  t.after(() => {
    setSealingKey(null);
    rmSync(source, { recursive: true, force: true });
    rmSync(target, { recursive: true, force: true });
  });
  const root = join(source, "notes");
  const file = join(root, folder, name);
  const external = join(source, "external.md");
  writeFileSync(external, "untouched");
  for (const marker of [".obsidian", "unsupported.txt", "hardlink.md", ...(process.platform === "win32" ? [] : ["linked.md"])]) {
    const path = join(root, marker);
    if (marker === ".obsidian") mkdirSync(path);
    if (marker === "unsupported.txt") writeFileSync(path, "unclassified");
    if (marker === "hardlink.md") linkSync(external, path);
    if (marker === "linked.md") symlinkSync(external, path);
    assert.throws(() => migrateBuiltInNotes(source, target), /unsupported/);
    assert.equal(existsSync(join(target, "notes")), false);
    rmSync(path, { recursive: true, force: true });
  }
  assert.equal(readFileSync(external, "utf8"), "untouched");
  migrateBuiltInNotes(source, target);
  assertEncrypted(join(target, "notes"));
  assert.throws(() => migrateBuiltInNotes(source, target), /unsupported/);
  verifyBuiltInNotes(target);
  setSealingKey(Buffer.alloc(32, 124));
  assert.throws(() => verifyBuiltInNotes(target), /authenticate/);
  assert.equal(readFileSync(file, "utf8"), note);
});

test("built-in Notes encrypt names and Markdown while preserving worker policies, compare-and-swap, import and reset", {
  skip: process.platform === "win32" ? "Requires Seatbelt or bubblewrap" : false,
}, async t => {
  const source = fixture();
  const session = startTestBroker();
  user(LOCAL_USER);
  setSealingKey(key);
  _setSandboxStatusForTest({ level: "os", engine: process.platform === "linux" ? "linux-bwrap" : "macos-seatbelt", detail: "Notes test" });
  t.after(() => {
    resetFileHelper();
    setSealingKey(null);
    session.close();
    rmSync(source, { recursive: true, force: true });
  });
  migrateBuiltInNotes(source, DATA_DIR);
  const root = defaultNotesRoot();
  const rel = folder + "/" + name;
  const old = await readNoteAsync(LOCAL_USER, rel);
  assert.equal(old.content, note);
  assert.equal(old.updatedAt, statSync(join(source, "notes", rel)).mtimeMs);
  assert.equal((await getNotesWorkspaceAsync(LOCAL_USER)).tree[0]?.children?.length, 2);
  const snap = JSON.stringify(await notesFileRequest(root, "inspect", { path: join(root, rel) }));
  await writeNoteAsync(LOCAL_USER, rel, "private change", snap);
  await assert.rejects(writeNoteAsync(LOCAL_USER, rel, "stale content", snap), /changed/);
  await assert.rejects(writeNoteAsync(LOCAL_USER, rel, "<script>alert(1)</script>"), /refused/);
  await assert.rejects(writeNoteAsync(LOCAL_USER, "AGENTS.md", "instruction"), /sandbox/);
  await assert.rejects(deleteNoteEntryAsync(LOCAL_USER, folder), /empty folders/);
  await assert.rejects(notesFileRequest(root, "read", { path: join(root, "..", "state.enc") }), /not available/);
  await Promise.all([createNoteFolderAsync(LOCAL_USER, "Empty"), writeNoteAsync(LOCAL_USER, "Other.md", "Other")]);
  await renameNoteEntryAsync(LOCAL_USER, rel, "Things/Changed.md");
  resetFileHelper();
  assert.deepEqual(await searchNotesAsync(LOCAL_USER, "private change"), [{ path: "Things/Changed.md", match: "content" }]);
  const exported = await collectBuiltInNotesForExport();
  assert.equal(exported.notes.length, 2);
  assert.equal(exported.emptyFolders.length, 2);
  const restore = new NoteRestore(root);
  assert.equal(await restore.apply([], [{ rel, full: join(root, rel), content: note }]), 1);
  assert.equal(await restore.rollback(), true);
  await deleteNoteEntryAsync(LOCAL_USER, "Other.md");
  assertEncrypted(root);
  verifyBuiltInNotes(DATA_DIR);
  const blob = readdirSync(root).find(f => f !== "tree.enc")!;
  const file = join(root, blob);
  const saved = readFileSync(file);
  writeFileSync(file, saved.subarray(0, -1));
  await assert.rejects(writeNoteAsync(LOCAL_USER, "Things/Changed.md", "replacement"), /authenticate/);
  assert.throws(() => verifyBuiltInNotes(DATA_DIR), /authenticate/);
  writeFileSync(file, saved);
  assert.deepEqual(await notesFileRequest(root, "clearBuiltinNotes", {}), { allRemoved: true });
  assert.deepEqual(readdirSync(root), ["tree.enc"]);
  verifyBuiltInNotes(DATA_DIR);
  assert.equal(readFileSync(join(source, "notes", rel), "utf8"), note);
});
