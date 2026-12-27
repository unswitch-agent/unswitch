import assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { _setSandboxStatusForTest, notesFileRequest, resetFileHelper } from "../server/files/sandbox/index.ts";
import { encodeTree } from "../server/notes/sealed.ts";
import { verifyBuiltInNotes } from "../server/notes/verify.ts";
import { createNoteAsync, createNoteFolderAsync, defaultNotesRoot, deleteNoteEntryAsync, getNotesWorkspaceAsync, NoteChangedError, readNoteAsync, renameNoteEntryAsync, writeNoteAsync } from "../server/notes/store.ts";
import { collectBuiltInNotesForExport, NoteRestore } from "../server/store/data-transfer-notes.ts";
import { DATA_DIR, LOCAL_USER, user } from "../server/store/db.ts";
import { setSealingKey } from "../server/store/sealed.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

const key = Buffer.alloc(32, 123);
const note = "Different private contents.\r\n";
const folder = "Private research";
const name = "Unreleased ideas.md";

function assertEncrypted(root: string) {
  for (const file of readdirSync(root)) {
    assert.match(file, /^(?:tree|[a-f0-9]{32})\.enc$/);
    const bytes = readFileSync(join(root, file));
    assert.equal(bytes.subarray(0, 4).toString(), "USW2");
    for (const value of [folder, name, "Different private contents", "private change"]) assert.ok(!bytes.includes(value));
  }
}

test("built-in Notes encrypt names and Markdown while preserving worker policies, compare-and-swap, import and reset", {
  skip: process.platform === "win32" ? "Requires Seatbelt or bubblewrap" : false,
}, async t => {
  const session = startTestBroker();
  user(LOCAL_USER);
  setSealingKey(key);
  _setSandboxStatusForTest({ level: "os", engine: process.platform === "linux" ? "linux-bwrap" : "macos-seatbelt", detail: "Notes test" });
  t.after(() => {
    resetFileHelper();
    setSealingKey(null);
    session.close();
  });
  const root = defaultNotesRoot();
  writeFileSync(join(root, "tree.enc"), encodeTree([]));
  const rel = folder + "/" + name;
  await createNoteFolderAsync(LOCAL_USER, folder + "/Empty");
  await writeNoteAsync(LOCAL_USER, rel, note);
  const old = await readNoteAsync(LOCAL_USER, rel);
  assert.equal(old.content, note);
  assert.equal((await getNotesWorkspaceAsync(LOCAL_USER)).tree[0]?.children?.length, 2);
  const snap = JSON.stringify(await notesFileRequest(root, "inspect", { path: join(root, rel) }));
  await writeNoteAsync(LOCAL_USER, rel, "private change", snap);
  await assert.rejects(writeNoteAsync(LOCAL_USER, rel, "stale content", snap), /changed/);
  await assert.rejects(writeNoteAsync(LOCAL_USER, rel, "<script>alert(1)</script>"), /refused/);
  await assert.rejects(writeNoteAsync(LOCAL_USER, "AGENTS.md", "instruction"), /sandbox/);
  const taken = (err: unknown) => err instanceof NoteChangedError && err.current?.content === "private change";
  for (const same of [rel, rel.replace(/\.md$/, ""), ...(process.platform === "darwin" ? [rel.toUpperCase()] : [])]) {
    await assert.rejects(createNoteAsync(LOCAL_USER, same, "# Starter"), taken, same);
  }
  await assert.rejects(deleteNoteEntryAsync(LOCAL_USER, folder), /empty folders/);
  await assert.rejects(notesFileRequest(root, "read", { path: join(root, "..", "state.enc") }), /not available/);
  await Promise.all([createNoteFolderAsync(LOCAL_USER, "Empty"), writeNoteAsync(LOCAL_USER, "Other.md", "Other")]);
  await renameNoteEntryAsync(LOCAL_USER, rel, "Things/Changed.md");
  resetFileHelper();
  assert.equal((await readNoteAsync(LOCAL_USER, "Things/Changed.md")).content, "private change");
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
  setSealingKey(Buffer.alloc(32, 124));
  assert.throws(() => verifyBuiltInNotes(DATA_DIR), /authenticate/);
  setSealingKey(key);
  assert.deepEqual(await notesFileRequest(root, "clearBuiltinNotes", {}), { allRemoved: true });
  assert.deepEqual(readdirSync(root), ["tree.enc"]);
  verifyBuiltInNotes(DATA_DIR);
});
