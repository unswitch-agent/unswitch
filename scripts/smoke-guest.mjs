// Run from a staged installation with its Node binary and --import tsx. To test a guest that something else starts,
// such as a container, pass the command that starts it.
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn } from "node:child_process";
import os from "node:os";
import { once } from "node:events";
import path from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const launcher = pathToFileURL(path.resolve("server/guest/launch.ts"));
const data = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-smoke-"));
// Standalone guest smoke runs outside the broker supervisor on a throwaway empty dir.
process.env.NODE_ENV ||= "test";
const [command, ...args] = process.argv.slice(2);
const child = command ? spawn(command, args, { stdio: "pipe" }) : process.platform === "win32"
  ? spawn(path.join(process.env.SystemRoot || "C:\\Windows", "System32", "wsl.exe"),
    ["-d", "Unswitch", "-u", "unswitch", "--exec", "/usr/local/libexec/unswitch-gondolin", "--run"], { stdio: "pipe" })
  : (await import(launcher.href)).launchGuest(data);
let stderr = "";
child.stderr.on("data", chunk => {
  const text = String(chunk);
  stderr += text;
  process.stderr.write(text);
});
const closed = once(child, "close");
const timer = setTimeout(() => {
  console.error("Guest smoke test exceeded 180s");
  child.kill("SIGKILL");
  process.exitCode = 1;
}, 180_000);
const send = frame => child.stdin.write("C" + JSON.stringify(frame) + "\n");
let requests = 0;
let executed = false;
try {
  for await (const line of createInterface({ input: child.stdout })) {
    if (line === "UNSWITCH-GUEST/1") {
      child.stdin.write("C+\n");
      continue;
    }
    assert.equal(line[0], "C");
    const frame = JSON.parse(line.slice(1));
    switch (frame.op) {
      case "ready":
        send({ op: "exec", script: "set -e; test \"$(id -u)\" = 1000; python3 -c 'print(6*7)'; curl -fsS https://example.test/smoke" });
        break;
      case "effect":
        assert.equal(frame.effect, "http");
        assert.equal(frame.payload.url, "https://example.test/smoke");
        assert.equal(frame.payload.method, "GET");
        requests++;
        send({ op: "reply", id: frame.id, value: { status: 200, contentType: "text/plain", body: "reviewed" } });
        break;
      case "exit":
        assert.equal(frame.code, 0, frame.stderr);
        assert.equal(frame.stdout, "42\nreviewed");
        executed = true;
        child.stdin.end();
        break;
      default: throw new Error("Unexpected guest frame.");
    }
  }
  const exitCode = (await closed)[0];
  if (
    exitCode !== 0 &&
    process.platform === "darwin" &&
    process.env.UNSWITCH_CI_ALLOW_NO_HVF === "1" &&
    stderr.includes("HV_UNSUPPORTED")
  ) {
    console.log("Skipping guest VM boot on virtualized macOS CI runner without Hypervisor.framework (HV_UNSUPPORTED); bundle verification, Seatbelt, and QEMU launch verified.");
  } else {
    assert.equal(exitCode, 0);
    assert.ok(executed);
    assert.equal(requests, 1);
    console.log("Packaged guest executed Python and one mediated HTTPS request.");
  }
} finally {
  child.stdin.end();
  await closed;
  clearTimeout(timer);
  fs.rmSync(data, { recursive: true, force: true });
}
