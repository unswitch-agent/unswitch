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
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { DATA_DIR, freshUserState } from "../server/store/db.ts";
import { decryptVault, encryptVault } from "../server/store/keyring/index.ts";
import { loadHeader, unlockProfile } from "../server/store/profile.ts";
import { CHATS, CHATS_FORMAT, PROFILE, STATE, VAULT } from "../server/store/profile-files.ts";
import { openRoot, readRecoveryFile, type KeySource } from "../server/store/profile-keys.ts";
import { restoreSnapshot, verifySnapshot } from "../server/store/profile-restore.ts";
import { readBlob, writeBlob } from "../server/store/sealed-blobs.ts";
import { decryptRecord, encryptRecord, isSealed, seal, unseal } from "../server/store/sealed.ts";

const marker = "synthetic-confidential-record";
const fileId = "art_abc0123400000001";
function fixture(t: TestContext) {
  const base = realpathSync(mkdtempSync(join(DATA_DIR, "profiles-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const dir = join(base, "app");
  mkdirSync(dir);
  const map = new Map<string, Buffer>();
  let creates = 0;
  const legacy = randomBytes(32);
  const status = { backend: "env" as const, detail: "fixture" };
  const keys: KeySource = {
    legacy: () => ({ key: legacy, status }),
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
  };
  const bytes = JSON.stringify({ version: 2, users: { local: oldState } });
  const secrets = JSON.stringify({ credentials: {}, blobs: { private: marker } });
  function seed() {
    for (const folder of ["broker-private", "chat-files", "notes/empty", "memory-index"])
      mkdirSync(join(dir, folder), { recursive: true });
    writeFileSync(join(dir, VAULT), encryptVault(secrets, legacy));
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
    legacy,
    seed,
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
test("upgrade retains state, original vault, files and external paths across two cold opens and a move", async (t) => {
  const f = fixture(t);
  f.seed();
  const external = join(f.base, "external");
  mkdirSync(join(external, ".obsidian"), { recursive: true });
  const file = join(external, "outside.md");
  writeFileSync(file, marker);
  const before = statSync(file);
  const original = await unlockProfile(f.dir, f.options);
  const runtime = Buffer.from(original.runtimeKey);
  assert.equal(unseal("state", "main", readFileSync(join(f.dir, STATE))).toString(), f.bytes);
  assert.equal(decryptVault(readFileSync(join(f.dir, VAULT), "utf8"), original.vaultKey.key), f.secrets);
  assert.equal(readBlob(join(f.dir, "chat-files", fileId), "chat-files/" + fileId).toString(), marker);
  assert.throws(() => decryptVault(readFileSync(join(f.dir, VAULT), "utf8"), runtime));
  await assert.rejects(unlockProfile(f.dir, f.options), /in use/);
  assert.ok(isSealed());
  original.finishMigration();
  original.close();
  inspect(f.dir);
  assert.ok(statSync(join(f.dir, "state.json")).isDirectory());
  assert.equal(existsSync(join(f.dir, "memory-index")), false);
  const moved = join(f.base, "moved");
  renameSync(f.dir, moved);
  for (let i = 0; i < 2; i++) {
    const reopened = await unlockProfile(moved, {
      ...f.options,
      recoveryFile: () => { throw new Error("The recovery medium is offline."); },
    });
    assert.deepEqual(reopened.runtimeKey, runtime);
    reopened.close();
  }
  assert.equal(f.creates(), 1);
  assert.equal(statSync(file).mtimeMs, before.mtimeMs);
  assert.equal(statSync(file).mode, before.mode);
  assert.equal(readFileSync(file, "utf8"), marker);
});
for (const at of ["header", "staged", "held", "published", "active", "cleanup"]) {
  test("interruption after " + at + " safely resumes using the original device and recovery code", async (t) => {
    const f = fixture(t);
    f.seed();
    await assert.rejects(async () => {
      const pending = await unlockProfile(f.dir, {
        ...f.options,
        checkpoint(phase) {
          if (phase === at) throw new Error("interrupted");
        },
      });
      try {
        pending.finishMigration();
      } finally {
        pending.close();
      }
    }, /interrupted/);
    const header = loadHeader(f.meta);
    const recovered = await unlockProfile(f.dir, f.options);
    recovered.finishMigration();
    assert.equal(unseal("state", "main", readFileSync(join(f.dir, STATE))).toString(), f.bytes);
    recovered.close();
    assert.equal(f.creates(), 1);
    assert.deepEqual(loadHeader(f.meta), header);
    inspect(f.dir);
  });
}
test("a missing key, invalid recovery attempt, damaged or missing files never reseed a store", async (t) => {
  const f = fixture(t);
  const original = await unlockProfile(f.dir, f.options);
  original.finishMigration();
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
test("authenticate legacy data before provisioning and never follow external links", async (t) => {
  const f = fixture(t);
  f.seed();
  await assert.rejects(unlockProfile(f.dir, { ...f.options, keys: { ...f.keys, legacy: () => null } }), /missing/i);
  f.legacy.fill(0);
  await assert.rejects(unlockProfile(f.dir, f.options));
  const external = join(f.base, "out.md");
  writeFileSync(external, marker);
  const target = join(f.dir, "notes", "link.md");
  for (const makeLink of [linkSync, symlinkSync]) {
    makeLink(external, target);
    await assert.rejects(unlockProfile(f.dir, f.options), /Unsafe/);
    rmSync(target);
  }
  assert.equal(f.creates(), 0);
  assert.equal(readFileSync(join(f.dir, "state.json"), "utf8"), f.bytes);
  assert.equal(readFileSync(external, "utf8"), marker);
});
test("verify, renew and restore to a new host without reactivating credentials or grants", async (t) => {
  const f = fixture(t);
  f.seed();
  const opened = await unlockProfile(f.dir, f.options);
  opened.finishMigration();
  opened.close();
  const backup = join(f.base, "backup");
  const action = { ...f.options, action: "backup" as const, destination: backup };
  (await unlockProfile(f.dir, action)).close();
  await assert.rejects(unlockProfile(f.dir, action));
  await assert.rejects(unlockProfile(f.dir, { ...action, destination: join(f.dir, "notes", "nested") }));
  const rotated = randomBytes(32);
  const second = join(f.base, "second");
  (await unlockProfile(f.dir, { ...action, action: "renew", recoveryFile: rotated, destination: second })).close();
  assert.equal(verifySnapshot(backup, f.recoveryFile), opened.id);
  assert.equal(verifySnapshot(second, rotated), opened.id);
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
  assert.deepEqual(JSON.parse(decryptVault(readFileSync(join(restored, VAULT), "utf8"), profile.vaultKey.key)), {
    credentials: {},
    blobs: {},
  });
  profile.close();
  inspect(restored);
  writeFileSync(join(backup, "data", STATE), "truncated");
  assert.throws(() => verifySnapshot(backup, f.recoveryFile));
  assert.equal(verifySnapshot(second, rotated), opened.id);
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
  const sealed = encryptRecord(f.legacy, "domain", "id", Buffer.from(marker));
  assert.throws(() => decryptRecord(f.legacy, "domain", "other", sealed));
  assert.throws(() => decryptRecord(f.legacy, "other", "id", sealed));
  assert.throws(() => decryptRecord(f.legacy, "domain", "id", sealed.subarray(0, -1)));
});

test("an ambiguous deployment, prior binding or unowned cache must stop before key creation", async (t) => {
  for (const name of [
    "broker-private/storage.binding",
    "broker-private/storage-v3",
    "broker-private/child-volumes",
    "memory-index/other.md",
    ".obsidian",
  ]) {
    const f = fixture(t);
    f.seed();
    writeFileSync(join(f.dir, name), marker);
    await assert.rejects(unlockProfile(f.dir, f.options));
    assert.equal(f.creates(), 0);
    assert.equal(readFileSync(join(f.dir, name), "utf8"), marker);
    assert.equal(readFileSync(join(f.dir, "state.json"), "utf8"), f.bytes);
  }
});
test("an authenticated legacy file key is retained only in encrypted recovery storage", async (t) => {
  const f = fixture(t);
  f.seed();
  const file = join(f.dir, "broker-private", "vault.key");
  writeFileSync(file, f.legacy.toString("hex"), { mode: 0o600 });
  const profile = await unlockProfile(f.dir, { ...f.options, keys: { ...f.keys, legacy: () => null } });
  profile.finishMigration();
  assert.equal(existsSync(file), false);
  assert.equal(decryptVault(readFileSync(join(f.dir, VAULT), "utf8"), profile.vaultKey.key), f.secrets);
  profile.close();
  assert.equal(f.creates(), 1);
});
test("restrictive checkpoints win on upgrade and a damaged backup prevents source cleanup", async (t) => {
  const f = fixture(t);
  f.seed();
  const limited = f.bytes.replace("grant1", "revoked");
  writeFileSync(join(f.dir, "state.json.rollback"), limited);
  writeFileSync(join(f.dir, "state.json.rollback.retired"), f.bytes);
  const restrictedVault = JSON.stringify({ credentials: {}, blobs: {} });
  writeFileSync(join(f.dir, VAULT + ".rollback"), encryptVault(restrictedVault, f.legacy));
  const p = await unlockProfile(f.dir, f.options);
  try {
    assert.equal(unseal("state", "main", readFileSync(join(f.dir, STATE))).toString(), limited);
    assert.equal(decryptVault(readFileSync(join(f.dir, VAULT), "utf8"), p.vaultKey.key), restrictedVault);
    const transaction = readdirSync(f.meta).find((name) => /^[0-9a-f]{32}$/.test(name))!;
    const work = join(f.meta, transaction);
    const originals = readdirSync(join(work, "original"));
    assert.ok(originals.length);
    writeFileSync(join(work, "backup", "data", STATE), "truncated");
    assert.throws(() => p.finishMigration());
    assert.deepEqual(readdirSync(join(work, "original")), originals);
  } finally {
    p.close();
  }
});

test("lost device key after publication starts can be recovered without a second root", async (t) => {
  const f = fixture(t);
  f.seed();
  await assert.rejects(
    unlockProfile(f.dir, {
      ...f.options,
      checkpoint(phase) {
        if (phase === "held") throw new Error("interrupted");
      },
    }),
    /interrupted/,
  );
  const header = loadHeader(f.meta);
  f.map.clear();
  const recovered = await unlockProfile(f.dir, { ...f.options, action: "recover" });
  recovered.finishMigration();
  assert.equal(unseal("state", "main", readFileSync(join(f.dir, STATE))).toString(), f.bytes);
  recovered.close();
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
  opened.finishMigration();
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
