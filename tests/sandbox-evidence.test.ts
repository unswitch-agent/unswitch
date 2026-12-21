import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { selfTest } from "../server/files/sandbox/self-test.ts";
import { accessVerdict, networkNamespaceVerdict, probeOutput } from "../server/security/sandbox-evidence.ts";

test("runtime verification requires a completed probe even when stdout looks like a denial", () => {
  const ok = { status: 0, signal: null, stdout: "EPERM" };
  assert.equal(probeOutput(ok), "EPERM");
  for (const failure of [{ signal: "SIGTERM" }, { status: null }, { status: 1 }, { stdout: "" }, { error: new Error("ETIMEDOUT") }]) {
    assert.throws(() => probeOutput({ ...ok, ...failure }), /did not complete/);
  }
});

test("file, process and network probes recognize only the expected OS effects", () => {
  for (const code of ["EPERM", "EACCES"]) assert.equal(accessVerdict("macos-seatbelt", false, code), "denied");
  for (const code of ["ENOENT", "EIO", "ENETUNREACH", "ECONNREFUSED", "ETIMEDOUT", "EAGAIN", undefined]) {
    assert.equal(accessVerdict("macos-seatbelt", false, code), "inconclusive");
  }
  assert.equal(accessVerdict("macos-seatbelt", undefined, "EPERM"), "inconclusive");
  assert.equal(accessVerdict("macos-seatbelt", true, undefined), "allowed");
  assert.equal(accessVerdict("linux-bwrap", false, "ENOENT", "hidden"), "denied");
  assert.equal(accessVerdict("linux-bwrap", false, "ENOENT", "sentinel"), "inconclusive");
  assert.equal(accessVerdict("linux-bwrap", false, "EROFS", "read-only"), "denied");
  assert.equal(accessVerdict("linux-bwrap", false, "EACCES", "sentinel"), "denied");
  assert.equal(accessVerdict("linux-bwrap", false, "ENOSPC", "read-only"), "inconclusive");
  assert.equal(accessVerdict("linux-bwrap", false, "EPERM", "seccomp"), "denied");
  assert.equal(accessVerdict("linux-bwrap", false, "ENOENT", "seccomp"), "inconclusive");
  assert.equal(networkNamespaceVerdict("net:[123]", "net:[456]"), "denied");
  assert.equal(networkNamespaceVerdict("net:[123]", "net:[123]"), "allowed");
  for (const invalid of [undefined, "", "net:[]", "unavailable"]) {
    assert.equal(networkNamespaceVerdict("net:[123]", invalid), "inconclusive");
  }
});

test("the worker self-test rejects unrelated failures and missing evidence with all other controls valid", async () => {
  const run = (failedOp?: string) => selfTest({
    engine: "macos-seatbelt",
    label: "test",
    available: () => ({ ok: true }),
    spawnSpec() { throw new Error("No process should start"); },
  }, false, () => ({
    async request(op, args) {
      const target = args.path ?? "";
      if (op === "probe" && ["inside.txt", ".env.example"].includes(path.basename(target))) return { readable: true };
      if (op === "probeWrite" && path.basename(path.dirname(target)) === "read-write") return { writable: true };
      const code = op === failedOp ? "EIO" : "EPERM";
      if (op === "probe") return { readable: false, code };
      if (op === "probeWrite") return { writable: false, code };
      if (op === "probeFork") return { forked: false, code };
      return op === failedOp ? {} : { allowed: false, code };
    },
    stop() { /* In-memory fixture. */ },
  }));
  assert.equal(await run(), null);
  for (const op of ["probe", "probeWrite", "probeFork", "probeNet"]) {
    assert.match(await run(op) ?? "", /inconclusive/);
  }
});
