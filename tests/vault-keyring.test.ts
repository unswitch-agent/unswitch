import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { EncryptedVaultStore } from "../server/store/credentials.ts";
import { decryptVault, encryptVault, type KeyringDriver, resolveMasterKey } from "../server/store/keyring/index.ts";
import { linuxKeyringDriver } from "../server/store/keyring/linux.ts";

describe("encrypted secret vault and cross-platform keyring", () => {
  it("encrypts and decrypts with AES-256-GCM and rejects tampered ciphertext or tags", () => {
    const key = randomBytes(32);
    const secret = JSON.stringify({ apiKey: "sk-test-secret-12345" });
    const sealed = encryptVault(secret, key);

    assert.equal(sealed.includes("sk-test-secret"), false, "plaintext secret must not appear in vault.enc");
    assert.equal(decryptVault(sealed, key), secret);

    // Wrong key fails authentication.
    assert.throws(() => decryptVault(sealed, randomBytes(32)));

    // Tampered ciphertext fails authentication.
    const parsed = JSON.parse(sealed) as { v: number; alg: string; iv: string; tag: string; ct: string };
    const ctBuf = Buffer.from(parsed.ct, "base64");
    ctBuf[0] ^= 0xff;
    parsed.ct = ctBuf.toString("base64");
    assert.throws(() => decryptVault(JSON.stringify(parsed), key));
  });

  it("supports UNSWITCH_MASTER_KEY env var and validates key length", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-envkey-"));
    try {
      const hex = randomBytes(32).toString("hex");
      if (process.platform !== "linux") {
        assert.throws(() => resolveMasterKey(dir, { envKey: hex, driver: null }), /Keychain|only on headless Linux/);
        return;
      }
      const resolved = resolveMasterKey(dir, { envKey: hex, driver: null });
      assert.equal(resolved.status.backend, "env");
      assert.equal(resolved.key.toString("hex"), hex);

      assert.throws(() => resolveMasterKey(dir, { envKey: "too-short", driver: null }), /64 hexadecimal/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses native OS keyring driver when available and migrates existing fallback key", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-mock-keyring-"));
    try {
      const memoryRing = new Map<string, string>();
      const mockDriver: KeyringDriver = {
        backend: "macos-keychain",
        label: "Mock Keychain",
        available: () => true,
        loadKey: (s, a) => {
          const val = memoryRing.get(`${s}:${a}`);
          return val ? { status: "ok", key: val } : { status: "not-found" };
        },
        saveKey: (s, a, hex) => {
          memoryRing.set(`${s}:${a}`, hex);
          return true;
        },
        deleteKey: (s, a) => {
          memoryRing.delete(`${s}:${a}`);
        },
      };

      // First resolve creates fallback key when no driver is available.
      const fallback = resolveMasterKey(dir, { backendOverride: "file" });
      assert.equal(fallback.status.backend, "file-fallback");
      assert.equal(fs.existsSync(path.join(dir, "broker-private", "vault.key")), true);

      // Next resolve with OS keyring promotes the existing fallback key and deletes vault.key!
      const promoted = resolveMasterKey(dir, { driver: mockDriver, envKey: "" });
      assert.equal(promoted.status.backend, "macos-keychain");
      assert.equal(promoted.key.toString("hex"), fallback.key.toString("hex"));
      assert.equal(fs.existsSync(path.join(dir, "broker-private", "vault.key")), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("says when it could not remove the old key from the Linux keyring", t => {
    // Without a session bus nothing can reach the keyring of the computer that runs this test.
    const bus = process.env.DBUS_SESSION_BUS_ADDRESS;
    delete process.env.DBUS_SESSION_BUS_ADDRESS;
    t.after(() => { if (bus !== undefined) process.env.DBUS_SESSION_BUS_ADDRESS = bus; });
    assert.throws(() => linuxKeyringDriver.deleteKey("example.test.vault", "fixture", ""), /Could not remove the old key/);
  });

  it("fails closed when UNSWITCH_REQUIRE_OS_KEYRING=1 and no OS keyring is available", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-req-keyring-"));
    try {
      assert.throws(() => resolveMasterKey(dir, { driver: null, envKey: "", requireOsKeyring: true }), /No OS keyring/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails closed when vault.enc already exists and Keychain returns an error, never overwriting the vault", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-locked-vault-"));
    try {
      const memoryRing = new Map<string, string>();
      let locked = false;
      const driver: KeyringDriver = {
        backend: "macos-keychain",
        label: "Mock Keychain",
        available: () => true,
        loadKey: (s, a) => {
          if (locked) return { status: "error", detail: "User interaction is not allowed (Keychain locked)." };
          const val = memoryRing.get(`${s}:${a}`);
          return val ? { status: "ok", key: val } : { status: "not-found" };
        },
        saveKey: (s, a, hex, _dir, opts) => {
          if (!opts?.overwrite && memoryRing.has(`${s}:${a}`)) return false;
          memoryRing.set(`${s}:${a}`, hex);
          return true;
        },
        deleteKey: (s, a) => {
          memoryRing.delete(`${s}:${a}`);
        },
      };

      // Populate vault.enc normally while Keychain is unlocked.
      const store1 = new EncryptedVaultStore(dir, { driver, envKey: "" });
      await store1.writeSecret("openai", "sk-precious-secret-9999");
      const originalVaultBytes = fs.readFileSync(path.join(dir, "broker-private", "vault.enc"), "utf8");

      // Simulate Keychain lock / transient read failure on restart.
      locked = true;
      const store2 = new EncryptedVaultStore(dir, { driver, envKey: "" });
      assert.equal(store2.locked, true, "Vault must lock instead of generating a new master key");
      await assert.rejects(() => store2.writeSecret("anthropic", "sk-new-key"), /locked|unavailable/i);
      assert.throws(() => store2.writeBlob("test:blob", { a: 1 }), /locked|unavailable/i);
      // Original vault.enc MUST be completely untouched on disk!
      assert.equal(fs.readFileSync(path.join(dir, "broker-private", "vault.enc"), "utf8"), originalVaultBytes);

      // Once Keychain unlocks again, original credentials decrypt cleanly.
      locked = false;
      const store3 = new EncryptedVaultStore(dir, { driver, envKey: "" });
      assert.equal(store3.locked, false);
      assert.equal(await store3.readSecret("openai"), "sk-precious-secret-9999");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("opens a vault written with the fallback key file when the keyring holds a stale key, changing neither key", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-stale-keyring-"));
    try {
      let keyringKey: string | null = null;
      let keyringWrites = 0;
      const driver: KeyringDriver = {
        backend: "macos-keychain",
        label: "Mock Keychain",
        available: () => true,
        loadKey: () => (keyringKey ? { status: "ok", key: keyringKey } : { status: "error", detail: "The keyring is not available." }),
        saveKey: () => {
          keyringWrites += 1;
          return true;
        },
        deleteKey: () => {
          keyringWrites += 1;
        },
      };
      const keyFile = path.join(dir, "broker-private", "vault.key");
      const vaultFile = path.join(dir, "broker-private", "vault.enc");

      // First run while the keyring is unavailable: the vault is written with the fallback key file.
      const firstRun = new EncryptedVaultStore(dir, { driver, envKey: "", requireOsKeyring: false });
      await firstRun.writeSecret("openai", "sk-written-with-fallback-4242");
      assert.equal(firstRun.keyring.backend, "file-fallback");
      const fallbackKey = fs.readFileSync(keyFile, "utf8");
      const vaultBytes = fs.readFileSync(vaultFile, "utf8");

      // The keyring is back, and it holds an older item that does not open this vault.
      keyringKey = randomBytes(32).toString("hex");
      const resolved = resolveMasterKey(dir, { driver, envKey: "", requireOsKeyring: false });
      assert.equal(resolved.key.toString("hex"), fallbackKey.trim());
      assert.equal(resolved.status.backend, "file-fallback");
      assert.match(resolved.status.detail, /Mock Keychain .*does not open this vault/);

      const recovered = new EncryptedVaultStore(dir, { driver, envKey: "", requireOsKeyring: false });
      assert.equal(recovered.locked, false, "the key file on disk opens the vault, so it must not lock");
      assert.equal(await recovered.readSecret("openai"), "sk-written-with-fallback-4242");
      assert.match(recovered.keyring.detail, /does not open this vault/);
      assert.equal(keyringWrites, 0, "the keyring item is neither overwritten nor deleted");
      assert.equal(fs.readFileSync(keyFile, "utf8"), fallbackKey, "the fallback key file is neither overwritten nor deleted");
      assert.equal(fs.readFileSync(vaultFile, "utf8"), vaultBytes);

      // Writes keep using the key that opened the vault.
      await recovered.writeSecret("anthropic", "sk-added-after-recovery");
      const reopened = new EncryptedVaultStore(dir, { driver, envKey: "", requireOsKeyring: false });
      assert.equal(await reopened.readSecret("openai"), "sk-written-with-fallback-4242");
      assert.equal(await reopened.readSecret("anthropic"), "sk-added-after-recovery");
      assert.equal(keyringWrites, 0);

      // The fallback is not used when only an OS keyring is acceptable, or when it does not open the vault either.
      const strict = new EncryptedVaultStore(dir, { driver, envKey: "", requireOsKeyring: true });
      assert.equal(strict.locked, true);
      const savedVault = fs.readFileSync(vaultFile, "utf8");
      fs.writeFileSync(keyFile, `${randomBytes(32).toString("hex")}\n`, { mode: 0o600 });
      const neither = new EncryptedVaultStore(dir, { driver, envKey: "", requireOsKeyring: false });
      assert.equal(neither.locked, true);
      assert.equal(neither.keyring.backend, "macos-keychain");
      assert.equal(fs.readFileSync(vaultFile, "utf8"), savedVault, "a vault that no key opens is left untouched");

      // A keyring key that opens the vault is used as before, whatever the key file holds.
      keyringKey = fallbackKey.trim();
      const viaKeyring = new EncryptedVaultStore(dir, { driver, envKey: "", requireOsKeyring: false });
      assert.equal(viaKeyring.locked, false);
      assert.equal(viaKeyring.keyring.backend, "macos-keychain");
      assert.equal(await viaKeyring.readSecret("anthropic"), "sk-added-after-recovery");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("retires obsolete plugin sign-ins on upgrade without clearing another account", t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-retired-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const open = () => new EncryptedVaultStore(dir, { backendOverride: "file" });
    const store = open();
    for (const id of ["signal:device", "uber:profile", "telegram:bot"]) store.writeBlob(id, { enrollment: "fixture" });
    for (const attempt of [1, 2]) {
      const next = open();
      assert.equal(next.locked, false, "Vault should open on launch " + attempt);
      assert.equal(next.readBlob("signal:device"), undefined);
      assert.equal(next.readBlob("uber:profile"), undefined);
      assert.deepEqual(next.readBlob("telegram:bot"), { enrollment: "fixture" });
    }
  });

  it("forgets orphaned credentials from every namespace and preserves browser sessions across restart", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-forget-"));
    const options = { backendOverride: "file" };
    try {
      const store = new EncryptedVaultStore(dir, options);
      await store.writeSecret("mcp_env:removed", "fixture");
      await store.writeSecret("unused-provider", "fixture");
      store.writeBlob("plugin:unknown", { token: "fixture" });
      store.writeBlob("runtime:sessions", [{ id: "active" }]);
      await store.forgetCredentials();
      await store.forgetCredentials();
      const reopened = new EncryptedVaultStore(dir, options);
      assert.deepEqual(await reopened.list(), []);
      assert.equal(reopened.readBlob("plugin:unknown"), undefined);
      assert.deepEqual(reopened.readBlob("runtime:sessions"), [{ id: "active" }]);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it("ignores top-level plaintext credentials.json in runtime-writable DATA_DIR and persists encrypted secrets & blobs inside broker-private", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-vault-l3-"));
    try {
      // A plaintext credentials.json planted in DATA_DIR must never be auto-adopted into broker-private.
      const planted = path.join(dir, "credentials.json");
      fs.writeFileSync(planted, JSON.stringify({ openai: { type: "api_key", key: "sk-planted-1234567890" } }), { mode: 0o600 });

      const store = new EncryptedVaultStore(dir, { backendOverride: "file" });
      assert.equal(await store.readSecret("openai"), undefined, "planted top-level credentials.json must never be imported");

      // Legitimately stored secrets & structured blobs round-trip encrypted inside broker-private/vault.enc.
      await store.writeSecret("openai", "sk-real-secret-7890");
      assert.equal(store.hint("openai"), "••••7890");
      const rawVault = fs.readFileSync(path.join(dir, "broker-private", "vault.enc"), "utf8");
      assert.equal(rawVault.includes("sk-real-secret-7890"), false);

      store.writeBlob("composio:oauth", { tokens: { access_token: "tok_secret_abc" } });
      const reloaded = new EncryptedVaultStore(dir, { backendOverride: "file" });
      assert.deepEqual(reloaded.readBlob("composio:oauth"), { tokens: { access_token: "tok_secret_abc" } });
      assert.equal(await reloaded.readSecret("openai"), "sk-real-secret-7890");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it("never adopts top-level vault.enc or vault.key from runtime-writable DATA_DIR into broker-private", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-vault-no-adopt-"));
    const options = { backendOverride: "file" };
    try {
      const first = new EncryptedVaultStore(dir, options);
      await first.writeSecret("openai", "sk-original-secret");
      const home = path.join(dir, "broker-private");
      for (const name of ["vault.enc", "vault.key"]) fs.renameSync(path.join(home, name), path.join(dir, name));
      fs.rmdirSync(home);

      const { vaultDir } = await import("../server/store/vault-paths.ts");
      assert.equal(vaultDir(dir), home);
      if (process.platform !== "win32") assert.equal(fs.statSync(home).mode & 0o777, 0o700);
      for (const name of ["vault.enc", "vault.key"]) {
        assert.equal(fs.existsSync(path.join(home, name)), false, `${name} from DATA_DIR must never be auto-adopted into broker-private`);
      }
      assert.equal(await new EncryptedVaultStore(dir, options).readSecret("openai"), undefined);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it("refuses a vault file whose authentication tag has been shortened", () => {
    const key = randomBytes(32);
    const sealed = JSON.parse(encryptVault("secret", key)) as { tag: string; iv: string };
    assert.equal(decryptVault(JSON.stringify(sealed), key), "secret");
    const shortTag = { ...sealed, tag: Buffer.from(sealed.tag, "base64").subarray(0, 4).toString("base64") };
    assert.throws(() => decryptVault(JSON.stringify(shortTag), key), /Unrecognized encrypted vault format/);
    const shortIv = { ...sealed, iv: Buffer.from(sealed.iv, "base64").subarray(0, 8).toString("base64") };
    assert.throws(() => decryptVault(JSON.stringify(shortIv), key), /Unrecognized encrypted vault format/);
  });
});
