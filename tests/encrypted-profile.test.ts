import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { DATA_DIR, freshUserState } from "../server/store/db.ts";
import { decryptVault, encryptVault } from "../server/store/keyring/index.ts";
import { _setWritePrivateHooksForTest } from "../server/store/private.ts";
import { loadHeader, unlockProfile } from "../server/store/profile.ts";
import { OlderProfileError } from "../server/store/profile-setup.ts";
import { CHATS, CHATS_FORMAT, PROFILE, STATE, VAULT } from "../server/store/profile-files.ts";
import { openRoot, readRecoveryFile, type KeySource } from "../server/store/profile-keys.ts";
import { restoreSnapshot, verifySnapshot } from "../server/store/profile-restore.ts";
import { readBlob, writeBlob } from "../server/store/sealed-blobs.ts";
import { decryptRecord, encryptRecord, isSealed, seal, subkey, unseal } from "../server/store/sealed.ts";

const marker = "synthetic-confidential-record";
const fileId = "art_abc0123400000001";
function fixture(t: TestContext) {
  const base = realpathSync(mkdtempSync(join(DATA_DIR, "profiles-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const dir = join(base, "app");
  mkdirSync(dir);
  const map = new Map<string, Buffer>();
  let creates = 0;
  const status = { backend: "env" as const, detail: "fixture" };
  const keys: KeySource = {
    earlier: () => false,
    async open(slot, create) {
      if (create) {
        creates++;
        assert.equal(map.has(slot), false, "must never update an existing device");
        map.set(slot, randomBytes(32));
      }
      const key = map.get(slot);
      if (!key) throw new Error("locked");
      return { key, status };
    },
  };
  const recoveryFile = randomBytes(32);
  const options = {
    keys,
    recoveryFile,
    prompt: async (): Promise<string> => {
      throw new Error("unexpected prompt");
    },
  };
  const oldState = {
    ...freshUserState(),
    installId: "inst_fixture",
    chats: [{ id: "chat_a", title: marker, readGrants: ["grant1"] }],
    folders: [{ path: join(base, "external") }],
    schedules: [{ id: "task1", enabled: true, nextRunAt: 100, approvedUrls: ["https://example.test/"] }],
    artifacts: [{ id: fileId, file: { bytes: marker.length } }],
    // From a release before skills had a text.
    learning: { procedures: [{ id: "lp_00000000000000a1", version: 1, status: "active", title: "Weekly update", steps: [{ instruction: "Collect the updates." }], createdAt: 5, updatedAt: 6 }] },
  };
  const bytes = JSON.stringify({ version: 2, users: { local: oldState } });
  const secrets = JSON.stringify({ credentials: {}, blobs: { private: marker } });
  /** What Unswitch has saved in a profile of this format after some use. */
  async function fill() {
    const opened = await unlockProfile(dir, options);
    writeFileSync(join(dir, STATE), seal("state", "main", Buffer.from(bytes)));
    writeFileSync(join(dir, VAULT), encryptVault(secrets, opened.vaultKey.key));
    mkdirSync(join(dir, "chat-files"));
    writeBlob(join(dir, "chat-files", fileId), "chat-files/" + fileId, Buffer.from(marker));
    opened.close();
    return opened.id;
  }
  /** What 0.1.3 and earlier saved, without encryption. */
  function older() {
    for (const folder of ["broker-private", "chat-files", "notes/empty", "memory-index"])
      mkdirSync(join(dir, folder), { recursive: true });
    writeFileSync(join(dir, VAULT), encryptVault(secrets, randomBytes(32)));
    writeFileSync(join(dir, "state.json"), bytes);
    writeFileSync(join(dir, "state.json.bak"), marker);
    writeFileSync(join(dir, "notes", marker + ".md"), marker);
    writeFileSync(join(dir, "chat-files", fileId), marker);
    writeFileSync(join(dir, "memory-index", "notes.db"), marker);
  }
  return {
    dir,
    base,
    options,
    keys,
    fill,
    older,
    bytes,
    secrets,
    map,
    creates: () => creates,
    recoveryFile,
    meta: join(dir, PROFILE),
  };
}
function inspect(root: string) {
  for (const file of readdirSync(root, { withFileTypes: true })) {
    assert.equal(file.name.includes(marker), false);
    const path = join(root, file.name);
    if (file.isDirectory()) inspect(path);
    else assert.ok(!readFileSync(path).includes(marker), "cleartext in " + file.name);
  }
}
test("a profile keeps its state, vault, files and external paths across two cold opens and a move", async (t) => {
  const f = fixture(t);
  await f.fill();
  const external = join(f.base, "external");
  mkdirSync(join(external, ".obsidian"), { recursive: true });
  const file = join(external, "outside.md");
  writeFileSync(file, marker);
  const before = statSync(file);
  const original = await unlockProfile(f.dir, f.options);
  const runtime = Buffer.from(original.runtimeKey);
  assert.throws(() => decryptVault(readFileSync(join(f.dir, VAULT), "utf8"), runtime));
  await assert.rejects(unlockProfile(f.dir, f.options), /in use/);
  assert.ok(isSealed());
  original.close();
  inspect(f.dir);
  assert.ok(statSync(join(f.dir, "state.json")).isDirectory());
  const moved = join(f.base, "moved");
  renameSync(f.dir, moved);
  for (let i = 0; i < 2; i++) {
    const reopened = await unlockProfile(moved, {
      ...f.options,
      recoveryFile: () => { throw new Error("The recovery medium is offline."); },
    });
    assert.deepEqual(reopened.runtimeKey, runtime);
    assert.equal(unseal("state", "main", readFileSync(join(moved, STATE))).toString(), f.bytes);
    assert.equal(decryptVault(readFileSync(join(moved, VAULT), "utf8"), reopened.vaultKey.key), f.secrets);
    assert.equal(readBlob(join(moved, "chat-files", fileId), "chat-files/" + fileId).toString(), marker);
    reopened.close();
  }
  assert.equal(f.creates(), 1);
  assert.equal(statSync(file).mtimeMs, before.mtimeMs);
  assert.equal(statSync(file).mode, before.mode);
  assert.equal(readFileSync(file, "utf8"), marker);
});
const stopAt = (at: string) => (phase: string) => {
  if (phase === at) throw new Error("interrupted");
};
for (const at of ["header", "stored", "active"]) {
  test("a first start interrupted after " + at + " continues with the original device and recovery code", async (t) => {
    const f = fixture(t);
    await assert.rejects(unlockProfile(f.dir, { ...f.options, checkpoint: stopAt(at) }), /interrupted/);
    const header = loadHeader(f.meta);
    // Any of the files may be the last one that reached the disk.
    if (at === "stored") rmSync(join(f.dir, VAULT));
    const opened = await unlockProfile(f.dir, f.options);
    assert.deepEqual(JSON.parse(unseal("state", "main", readFileSync(join(f.dir, STATE))).toString()), { version: 2, users: {} });
    assert.deepEqual(JSON.parse(decryptVault(readFileSync(join(f.dir, VAULT), "utf8"), opened.vaultKey.key)), { credentials: {}, blobs: {} });
    opened.close();
    assert.equal(f.creates(), 1);
    assert.deepEqual(loadHeader(f.meta), header);
  });
}
const temp = ".tmp-4321-0123456789ab";
/** A first start that stops when it saves this file of the setup folder. Returns the folder. */
async function interruptSetup(t: TestContext, f: ReturnType<typeof fixture>, file: string) {
  t.after(() => _setWritePrivateHooksForTest(null));
  _setWritePrivateHooksForTest({ onFileFsync: (path) => { if (path.endsWith(file)) throw new Error("Disk full"); } });
  await assert.rejects(unlockProfile(f.dir, f.options), /Disk full/);
  _setWritePrivateHooksForTest(null);
  const folder = join(f.dir, "broker-private", readdirSync(join(f.dir, "broker-private")).find((name) => name.startsWith("storage-v2.setup-"))!);
  // What a process that was killed there would not have removed.
  writeFileSync(join(folder, file + temp), "");
  return folder;
}
for (const file of ["preparing", "profile.json"]) {
  test("a first start interrupted before " + file + " was saved begins again", async (t) => {
    const f = fixture(t);
    await interruptSetup(t, f, file);
    const before = contents(f.dir);
    // Only a start may begin again.
    await assert.rejects(unlockProfile(f.dir, { ...f.options, action: "recover" }), /Missing encrypted profile header/);
    assert.deepEqual(contents(f.dir), before);
    const opened = await unlockProfile(f.dir, f.options);
    opened.close();
    assert.equal(loadHeader(f.meta).store, opened.id);
    assert.equal(readdirSync(join(f.dir, "broker-private")).filter((name) => /^storage-v2\.retired-[0-9a-f]{32}$/.test(name)).length, 1);
    (await unlockProfile(f.dir, f.options)).close();
    assert.equal(f.creates(), 2);
  });
}
test("an interrupted setup that may belong to a profile is refused and stays as it was", async (t) => {
  const cases: ((dir: string, setup: string) => void)[] = [
    (dir) => writeFileSync(join(dir, "broker-private", "storage.binding"), "0".repeat(32)),
    (_, setup) => writeFileSync(join(setup, "active"), "record"),
    (_, setup) => writeFileSync(join(setup, "profile.copy"), "damaged"),
    (_, setup) => mkdirSync(join(setup, "logs")),
    (_, setup) => mkdirSync(setup.slice(0, -32) + "0".repeat(32)),
    (dir) => writeFileSync(join(dir, STATE), "sealed"),
    (dir) => { mkdirSync(join(dir, "chat-files")); writeFileSync(join(dir, "chat-files", fileId), marker); },
  ];
  for (const change of cases) {
    const f = fixture(t);
    change(f.dir, await interruptSetup(t, f, "profile.json"));
    const before = contents(f.dir);
    await assert.rejects(unlockProfile(f.dir, f.options));
    assert.deepEqual(contents(f.dir), before);
    assert.equal(f.creates(), 1);
  }
});
test("a backup works after a stop while files were being written", async (t) => {
  const f = fixture(t);
  await f.fill();
  const left = [
    join("chat-files", "art_0000000000000001"),
    join("audio", "art_0000000000000002.mp3"),
    join("docks", "dock_0000000000000003"),
    join("context-archive", "a".repeat(64) + ".enc"),
    join("context-archive", "a".repeat(64) + "-" + "b".repeat(64) + ".enc"),
  ].map((name) => join(f.dir, name + temp));
  for (const folder of ["audio", "docks", "context-archive"]) mkdirSync(join(f.dir, folder));
  for (const file of left) writeFileSync(file, "partial");
  // A new file has two names until its temporary one is removed.
  const linked = join(f.dir, "chat-files", fileId + temp);
  linkSync(join(f.dir, "chat-files", fileId), linked);
  const backup = (name: string) => unlockProfile(f.dir, { ...f.options, action: "backup", destination: join(f.base, name) });
  const copied = await backup("backup");
  for (const file of [...left, linked]) assert.equal(existsSync(file), false, file);
  assert.equal(readBlob(join(f.dir, "chat-files", fileId), "chat-files/" + fileId).toString(), marker);
  copied.close();

  // Anything else is not ours to remove, and a backup still refuses it.
  const outside = join(f.base, "outside");
  writeFileSync(outside, marker);
  const others = ["report" + temp, fileId + ".tmp-1", "art_0000000000000001" + temp].map((name) => join(f.dir, "chat-files", name));
  writeFileSync(others[0], marker);
  writeFileSync(others[1], marker);
  symlinkSync(outside, others[2]);
  await assert.rejects(backup("refused"));
  (await unlockProfile(f.dir, f.options)).close();
  assert.deepEqual(readdirSync(join(f.dir, "chat-files")).sort(), [fileId, ...others.map((file) => file.slice(join(f.dir, "chat-files").length + 1))].sort());
  assert.equal(readFileSync(outside, "utf8"), marker);
});
test("a start removes the files of deleted artifacts and nothing that a state may still name", async (t) => {
  const f = fixture(t);
  await f.fill();
  const id = (n: number) => "art_" + String(n).padStart(16, "0");
  const path = (name: string) => join(f.dir, name);
  const add = (name: string, minutes: number) => {
    writeBlob(path(name), name, Buffer.from(marker));
    utimesSync(path(name), new Date(), new Date(Date.now() - minutes * 60_000));
  };
  const state = (...ids: string[]) => ({ ...freshUserState(), artifacts: ids.map((id) => ({ id })) });
  const save = (users: Record<string, unknown>, suffix = "") =>
    writeFileSync(path(STATE + suffix), seal("state", "main", Buffer.from(JSON.stringify({ version: 2, users }))));
  const start = async () => (await unlockProfile(f.dir, f.options)).close();
  const files = () => ["chat-files", "audio"].flatMap((folder) => readdirSync(path(folder)).map((name) => folder + "/" + name)).sort();

  const opened = await unlockProfile(f.dir, f.options);
  mkdirSync(path("audio"));
  rmSync(path("chat-files/" + fileId));
  const kept = ["chat-files/" + id(1), "chat-files/" + id(2), "audio/" + id(3) + ".mp3", "audio/" + id(3) + ".wav", "audio/older_name.mp3"];
  const deleted = ["chat-files/" + id(4), "audio/" + id(5) + ".mp3", "audio/" + id(6) + ".wav"];
  for (const name of [...kept, ...deleted]) add(name, 60);
  // Written after the last save, which may still have been under way.
  add("chat-files/" + id(7), -60);
  const all = files();
  const users = { local: state(id(1), id(3)), other: state(id(2)) };

  // A state that does not list files, or a second one that does, cannot tell which are deleted.
  save({});
  opened.close();
  await start();
  assert.deepEqual(files(), all);
  const again = await unlockProfile(f.dir, f.options);
  save({ ...users, damaged: { ...freshUserState(), artifacts: undefined } });
  again.close();
  await start();
  assert.deepEqual(files(), all);
  const third = await unlockProfile(f.dir, f.options);
  save(users);
  save({ ...users, local: state(id(1), id(3), id(4)) }, ".rollback");
  third.close();
  await start();
  assert.deepEqual(files(), all);
  rmSync(path(STATE + ".rollback"));
  // Maintenance only copies.
  (await unlockProfile(f.dir, { ...f.options, action: "backup", destination: join(f.base, "backup") })).close();
  assert.deepEqual(files(), all);

  await start();
  assert.deepEqual(files(), [...kept, "chat-files/" + id(7)].sort());
});
test("a missing key, invalid recovery attempt, damaged or missing files never reseed a store", async (t) => {
  const f = fixture(t);
  const original = await unlockProfile(f.dir, f.options);
  original.close();
  const before = loadHeader(f.meta);
  const root = openRoot(before, "recovery", f.recoveryFile);
  f.map.clear();
  await assert.rejects(unlockProfile(f.dir, f.options), /locked/);
  await assert.rejects(unlockProfile(f.dir, { ...f.options, action: "recover", recoveryFile: randomBytes(32) }));
  assert.deepEqual(loadHeader(f.meta), before);
  assert.equal(f.creates(), 1);
  (await unlockProfile(f.dir, { ...f.options, action: "recover" })).close();
  const after = loadHeader(f.meta);
  assert.notEqual(before.slot, after.slot);
  assert.deepEqual(openRoot(after, "device", f.map.get(after.slot)!), root);
  assert.equal(f.creates(), 2);
  for (const name of [STATE, VAULT, "notes/tree.enc", PROFILE + "/active"]) {
    const path = join(f.dir, name);
    renameSync(path, path + ".lost");
    await assert.rejects(unlockProfile(f.dir, f.options));
    assert.equal(existsSync(path), false);
    renameSync(path + ".lost", path);
  }
  writeFileSync(join(f.dir, STATE), "damaged");
  await assert.rejects(unlockProfile(f.dir, f.options));
  assert.equal(readFileSync(join(f.dir, STATE), "utf8"), "damaged");
  assert.equal(f.creates(), 2);
});
/** Every file and folder below a folder, with the contents. */
function contents(root: string, at = ""): Record<string, string> {
  return Object.assign({}, ...readdirSync(join(root, at), { withFileTypes: true }).map((entry) => {
    const name = join(at, entry.name);
    if (entry.name === "writer.lock") return {};
    return entry.isDirectory() ? { [name + "/"]: "", ...contents(root, name) } : { [name]: readFileSync(join(root, name), "hex") };
  }));
}
test("a profile from 0.1.3 or earlier is refused before a key exists, and stays as it was", async (t) => {
  const f = fixture(t);
  f.older();
  const before = contents(f.dir);
  const refused = () => assert.rejects(unlockProfile(f.dir, f.options), (error) => error instanceof OlderProfileError && /0\.1\.22/.test(error.message));
  await refused();
  assert.deepEqual(contents(f.dir), before);
  // Any part of such a profile is enough. What is missing may be on another disk.
  for (const name of ["state.json.bak", VAULT, "broker-private/vault.key", "notes/a.md", "chat-files/" + fileId, "memory-index/notes.db"]) {
    rmSync(f.dir, { recursive: true });
    mkdirSync(join(f.dir, name, ".."), { recursive: true });
    mkdirSync(join(f.dir, "broker-private"), { recursive: true });
    writeFileSync(join(f.dir, name), marker);
    await refused();
    assert.equal(readFileSync(join(f.dir, name), "utf8"), marker);
  }
  rmSync(f.dir, { recursive: true });
  mkdirSync(f.dir);
  await assert.rejects(unlockProfile(f.dir, { ...f.options, keys: { ...f.keys, earlier: () => true } }), /profile is missing/);
  assert.equal(f.creates(), 0);
  // Folders that the app makes before the first start hold nothing.
  mkdirSync(join(f.dir, "notes"));
  (await unlockProfile(f.dir, f.options)).close();
});
test("an upgrade that 0.1.22 or an earlier release did not finish is left to that release", async (t) => {
  const f = fixture(t);
  const pending = join(f.meta, "pending"), active = join(f.meta, "active"), complete = join(f.meta, "complete");
  const record = (sources: object) => {
    const root = openRoot(loadHeader(f.meta), "recovery", f.recoveryFile);
    writeFileSync(pending, encryptRecord(subkey(root, "migration"), "journal", "pending", Buffer.from(JSON.stringify({ transaction: "0".repeat(32), sources }))));
  };
  // Interrupted before anything was converted: the header is there and so are the originals.
  await assert.rejects(unlockProfile(f.dir, { ...f.options, checkpoint: stopAt("header") }), /interrupted/);
  const { store, slot } = loadHeader(f.meta);
  writeFileSync(join(f.meta, "preparing"), JSON.stringify({ store, slot }));
  f.older();
  let before = contents(f.dir);
  await assert.rejects(unlockProfile(f.dir, f.options), OlderProfileError);
  assert.deepEqual(contents(f.dir), before);
  for (const name of ["state.json", "state.json.bak", VAULT, "notes", "chat-files", "memory-index"]) rmSync(join(f.dir, name), { recursive: true });
  // The same release on a new computer had nothing to convert.
  (await unlockProfile(f.dir, f.options)).close();
  record({});
  for (const file of [active, complete, join(f.dir, VAULT)]) rmSync(file);
  (await unlockProfile(f.dir, f.options)).close();
  assert.equal(existsSync(pending), false);
  // Converted, but the unencrypted originals are still there.
  record({ "state.json": { hash: "", bytes: 1, identity: "" } });
  before = contents(f.dir);
  await assert.rejects(unlockProfile(f.dir, f.options), OlderProfileError);
  assert.deepEqual(contents(f.dir), before);
  record({});
  (await unlockProfile(f.dir, f.options)).close();
  assert.equal(existsSync(pending), false);
  assert.equal(f.creates(), 1);
});
test("verify, renew and restore to a new host without reactivating credentials or grants", async (t) => {
  const f = fixture(t);
  const id = await f.fill();
  const backup = join(f.base, "backup");
  const action = { ...f.options, action: "backup" as const, destination: backup };
  (await unlockProfile(f.dir, action)).close();
  await assert.rejects(unlockProfile(f.dir, action));
  await assert.rejects(unlockProfile(f.dir, { ...action, destination: join(f.dir, "notes", "nested") }));
  const rotated = randomBytes(32);
  const second = join(f.base, "second");
  (await unlockProfile(f.dir, { ...action, action: "renew", recoveryFile: rotated, destination: second })).close();
  assert.equal(verifySnapshot(backup, f.recoveryFile), id);
  assert.equal(verifySnapshot(second, rotated), id);
  assert.throws(() => verifySnapshot(second, f.recoveryFile));
  inspect(backup);
  f.map.clear();
  const restored = join(f.base, "restored");
  await assert.rejects(restoreSnapshot(backup, f.dir, f.recoveryFile, f.keys));
  await restoreSnapshot(backup, restored, f.recoveryFile, f.keys);
  const profile = await unlockProfile(restored, f.options);
  const local = JSON.parse(unseal("state", "main", readFileSync(join(restored, STATE))).toString()).users.local;
  assert.equal(local.chats[0].title, marker);
  assert.deepEqual(local.chats[0].readGrants, []);
  assert.deepEqual(local.folders, []);
  assert.notEqual(local.installId, "inst_fixture");
  assert.equal(local.schedules[0].enabled, false);
  assert.equal(local.schedules[0].needsImportReview, true);
  assert.deepEqual(local.schedules[0].approvedUrls, []);
  assert.deepEqual(local.savedSkills, [{ id: "lp_00000000000000a1", version: 1, name: "Weekly update", text: "1. Collect the updates.", state: "review", createdAt: 5, updatedAt: 6 }]);
  assert.deepEqual(JSON.parse(decryptVault(readFileSync(join(restored, VAULT), "utf8"), profile.vaultKey.key)), {
    credentials: {},
    blobs: {},
  });
  profile.close();
  inspect(restored);
  writeFileSync(join(backup, "data", STATE), "truncated");
  assert.throws(() => verifySnapshot(backup, f.recoveryFile));
  assert.equal(verifySnapshot(second, rotated), id);
});
test("recovery provisioning requires independent, private, confirmed keys", async (t) => {
  const f = fixture(t);
  const path = join(f.base, "offline");
  writeFileSync(path, f.recoveryFile.toString("hex"), { mode: 0o600 });
  assert.deepEqual(readRecoveryFile(path, f.dir), f.recoveryFile);
  assert.throws(() => readRecoveryFile(path, f.base));
  await assert.rejects(
    unlockProfile(f.dir, {
      ...f.options,
      recoveryFile: undefined,
      prompt: async () => randomBytes(32).toString("hex"),
    }),
  );
  assert.equal(f.creates(), 0);
  const key = randomBytes(32);
  const sealed = encryptRecord(key, "domain", "id", Buffer.from(marker));
  assert.throws(() => decryptRecord(key, "domain", "other", sealed));
  assert.throws(() => decryptRecord(key, "other", "id", sealed));
  assert.throws(() => decryptRecord(key, "domain", "id", sealed.subarray(0, -1)));
});

test("a prior binding, an unknown format or a stranger's cache must stop before key creation", async (t) => {
  for (const name of [
    "broker-private/storage.binding",
    "broker-private/storage-v3",
    "broker-private/child-volumes",
    "memory-index/other.md",
    ".obsidian",
  ]) {
    const f = fixture(t);
    mkdirSync(join(f.dir, name, ".."), { recursive: true });
    mkdirSync(join(f.dir, "broker-private"), { recursive: true });
    writeFileSync(join(f.dir, name), marker);
    const before = contents(f.dir);
    await assert.rejects(unlockProfile(f.dir, f.options));
    assert.equal(f.creates(), 0);
    assert.deepEqual(contents(f.dir), before);
  }
});
test("a restrictive copy that a crash left behind wins over the state and the vault it replaces", async (t) => {
  const f = fixture(t);
  await f.fill();
  const limited = f.bytes.replace(marker, "Limited copy");
  const opened = await unlockProfile(f.dir, f.options);
  writeFileSync(join(f.dir, STATE + ".rollback"), seal("state", "main", Buffer.from(limited)));
  writeFileSync(join(f.dir, VAULT + ".rollback"), "damaged");
  opened.close();
  await assert.rejects(unlockProfile(f.dir, f.options));
  rmSync(join(f.dir, VAULT + ".rollback"));
  const backup = join(f.base, "backup"), restored = join(f.base, "restored");
  (await unlockProfile(f.dir, { ...f.options, action: "backup", destination: backup })).close();
  await restoreSnapshot(backup, restored, f.recoveryFile, f.keys);
  const profile = await unlockProfile(restored, f.options);
  assert.equal(JSON.parse(unseal("state", "main", readFileSync(join(restored, STATE))).toString()).users.local.chats[0].title, "Limited copy");
  profile.close();
});

test("a device key lost during the first start can be recovered without a second root", async (t) => {
  const f = fixture(t);
  await assert.rejects(unlockProfile(f.dir, { ...f.options, checkpoint: stopAt("stored") }), /interrupted/);
  const header = loadHeader(f.meta);
  f.map.clear();
  (await unlockProfile(f.dir, { ...f.options, action: "recover" })).close();
  assert.deepEqual(
    openRoot(loadHeader(f.meta), "recovery", f.recoveryFile),
    openRoot(header, "recovery", f.recoveryFile),
  );
});

test("a chat's file is part of the profile: checked at the start, in a backup and in what is restored", async (t) => {
  const f = fixture(t);
  const name = "log_0123456789abcdef", other = "log_fedcba9876543210";
  const path = join(f.dir, CHATS, name);
  const write = (chatId: string, id = name) => writeBlob(join(f.dir, CHATS, id), `${CHATS}/${id}`, Buffer.from(JSON.stringify({ chatId, messages: [marker] })));
  const opened = await unlockProfile(f.dir, f.options);
  assert.ok(existsSync(join(f.dir, CHATS_FORMAT)), "installers read the format before they put back an earlier release");
  mkdirSync(join(f.dir, CHATS));
  write("chat_a");
  write("chat_gone", other);
  const state = { ...freshUserState(), chats: [{ id: "chat_a", title: marker }], messages: undefined, transcripts: undefined, chatFiles: { chat_a: name } };
  writeFileSync(join(f.dir, STATE), seal("state", "main", Buffer.from(JSON.stringify({ version: 3, users: { local: state } }))));
  opened.close();
  inspect(f.dir);

  const backup = (to: string) => unlockProfile(f.dir, { ...f.options, action: "backup", destination: join(f.base, to) });
  (await backup("backup")).close();
  const restored = join(f.base, "restored");
  await restoreSnapshot(join(f.base, "backup"), restored, f.recoveryFile, f.keys);
  (await unlockProfile(restored, f.options)).close();
  (await unlockProfile(restored, { ...f.options, action: "backup", destination: join(f.base, "again") })).close();
  inspect(restored);
  assert.deepEqual(readFileSync(join(restored, CHATS, name)), readFileSync(path));

  renameSync(path, path + ".lost");
  await assert.rejects(unlockProfile(f.dir, f.options), /saved chat is missing/);
  await assert.rejects(backup("incomplete"), /saved chat is missing/);
  assert.equal(existsSync(join(f.base, "incomplete")), false);
  renameSync(path + ".lost", path);
  const reopened = await unlockProfile(f.dir, f.options);
  write("chat_b");
  reopened.close();
  await assert.rejects(backup("swapped"), /does not match/);
});
