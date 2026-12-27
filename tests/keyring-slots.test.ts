import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { linuxKeyringDriver } from "../server/store/keyring/linux.ts";
import { windowsKeyringDriver } from "../server/store/keyring/windows.ts";

const service = "example.test.storage.v2";
const account = "device-" + "ba".repeat(16);
const key = "ab".repeat(32);

test("reset cannot remove a device slot", () => {
  for (const driver of [windowsKeyringDriver, linuxKeyringDriver]) {
    assert.throws(() => driver.deleteKey(service, account, ""), /cannot be removed/);
  }
});

test("macOS Keychain only creates with the key on stdin", () => {
  // The test preloader always substitutes a disposable Keychain on this platform.
  const source = readFileSync("server/store/keyring/macos.ts", "utf8");
  assert.match(source, /add-generic-password -s /);
  assert.doesNotMatch(source, /-U\b/);
  assert.match(source, /execFileSync\(SECURITY_BIN, \["-i"\], \{\s*input: cmd/);
  assert.match(source, /if \(account\.startsWith\("device-"\)\) throw/);
});

test("Windows DPAPI driver keeps secrets on stdin and avoids cmdlet autoloading or EncodedCommand stalls", () => {
  const source = readFileSync("server/store/keyring/windows.ts", "utf8");
  assert.match(source, /"-InputFormat",\s*"None"/);
  assert.match(source, /\$PSModuleAutoLoadingPreference = 'None'/);
  assert.match(source, /\[System\.Console\]::In\.ReadLine\(\)/);
  assert.match(source, /env\.PSModulePath =/);
  assert.doesNotMatch(source, /-EncodedCommand/);
  assert.doesNotMatch(source, /Add-Type/);
  assert.doesNotMatch(source, /Out-String/);
  assert.match(source, /if \(account\.startsWith\("device-"\)\) throw/);
});

// The synthetic peer exercises the shipped Python helper without contacting a
// desktop keyring. It refuses a replacement flag and simulates ambiguous results.
const mockLibsecret = String.raw`
import ctypes as c, runpy, sys
from unittest.mock import Mock
helper, action, case = sys.argv[1:]
secret, glib = Mock(), Mock()
c.CDLL = lambda name: glib if name.startswith("libglib") else secret
secret.secret_service_get_sync.return_value = 1
glib.g_hash_table_new.return_value = 2
glib.g_list_length.return_value = 2 if case == "duplicate" else 1

def search(api, schema, attrs, flags, cancellable, error):
    assert flags == {"create": 2, "read": 14, "delete": 6}[action]
    if case == "error":
        c.cast(error, c.POINTER(c.c_void_p))[0] = 1
    # A locked item is still there after the service was asked to remove it.
    removed = secret.secret_service_clear_sync.called and case != "locked"
    return 0 if removed or case in ["empty", "error"] else 1

def create(collection, schema, attrs, label, value, flags, cancellable, error):
    assert flags == 0
    secret.secret_value_new.assert_called_once_with(b"ab" * 32, 64, b"text/plain")
    return 1

def value(secret, size):
    c.cast(size, c.POINTER(c.c_size_t))[0] = 64
    return b"ab" * 32

secret.secret_service_search_sync.side_effect = search
secret.secret_item_create_sync.side_effect = create
secret.secret_value_get.side_effect = value
secret.secret_item_get_secret.return_value = 0 if case == "locked" else 1
sys.argv = [helper, action, "example.test", "fixture", "Fixture"]
runpy.run_path(helper, run_name="__main__")
if action == "create":
    secret.secret_item_create_sync.assert_called_once()
if action == "delete":
    secret.secret_service_clear_sync.assert_called_once_with(1, None, 2, None, None)
`;

test("Linux Secret Service creation never replaces, only a unique unlocked item is usable and removal is checked", (t) => {
  if (!existsSync("/usr/bin/python3")) return t.skip("No desktop Python 3");
  const run = (action: string, fixture: string) => {
    const result = spawnSync("/usr/bin/python3", ["-IS", "-c", mockLibsecret,
      "server/store/keyring/linux-secret.py", action, fixture], { input: action === "create" ? key : "", encoding: "utf8" });
    assert.equal(result.stderr, "");
    return result;
  };
  assert.equal(run("create", "empty").status, 0);
  assert.equal(run("read", "empty").status, 3);
  assert.equal(run("create", "occupied").status, 1);
  assert.equal(run("read", "occupied").stdout, key);
  for (const [fixture, status] of [["occupied", 0], ["duplicate", 0], ["empty", 3], ["locked", 1], ["error", 1]] as const) {
    const res = run("delete", fixture);
    assert.equal(res.status, status, fixture);
    assert.equal(res.stdout, "");
  }
  for (const mode of ["read", "create"]) {
    for (const failure of ["duplicate", "locked", "error"]) {
      const res = run(mode, failure);
      assert.equal(res.status, 1);
      assert.equal(res.stdout, "");
    }
  }
});
