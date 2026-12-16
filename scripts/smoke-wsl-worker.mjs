// Exercise the production broker's worker launch on the disposable Windows runner.
// The standalone WSL controller smoke uses a plain temporary directory instead.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, statfsSync } from "node:fs";
import { release } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { encodeJsonLine } from "../server/workers/framing.mjs";

function runInWsl() {
  assert.equal(process.platform, "win32");
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
  // Stream only tracked sources. The guest stays in the verified, root-owned distro bundle.
  const archive = execFileSync("git", [
    "archive", "--format=tar", "HEAD", "--", "server", "shared", "packaging/guest",
    "package.json", "package-lock.json", "scripts/smoke-wsl-worker.mjs",
  ], { maxBuffer: 64 * 1024 * 1024, timeout: 30_000 });
  const wsl = join(process.env.SystemRoot, "System32", "wsl.exe");
  execFileSync(wsl, ["-d", "Unswitch", "-u", "unswitch", "--exec", "/bin/sh", "-ec", `
    umask 077
    root=$(mktemp -d /tmp/unswitch-worker.XXXXXXXX)
    trap 'rm -rf --one-file-system -- "$root"' EXIT
    mkdir "$root/app"
    cd "$root/app"
    tar -xf -
    ln -s "$root/app" "$root/current"
    verifier="$root/current/server/guest/verify-bundle.mjs"
    # Simulate updating the app while the distro still has the previous guest.
    cp server/engine/pi-worker.mjs "$root/original"
    printf '\\n' >> server/engine/pi-worker.mjs
    if /usr/bin/node --disable-sigusr1 "$verifier" /opt/unswitch/guest 2>"$root/verify-error"; then
      echo "The installer accepted a stale guest through current" >&2
      exit 1
    fi
    grep -F 'server/engine/pi-worker.mjs changed' "$root/verify-error"
    mv "$root/original" server/engine/pi-worker.mjs
    /usr/bin/node --disable-sigusr1 "$verifier" /opt/unswitch/guest
    env -i PATH=/usr/bin:/bin HOME="$root" LANG=C NODE_ENV=production UNSWITCH_DATA_DIR="$root/data" \\
      /usr/bin/node --disable-sigusr1 --experimental-transform-types scripts/smoke-wsl-worker.mjs --worker
  `], { input: archive, stdio: ["pipe", "inherit", "inherit"], timeout: 300_000 });
}

export async function checkPiTurn(child) {
  const deadline = setTimeout(() => child.kill("SIGKILL"), 210_000);
  const operations = [];
  child.stderr.pipe(process.stderr, { end: false });
  child.stdin.on("error", () => { /* An early exit is checked below. */ });
  const send = frame => child.stdin.write("P" + encodeJsonLine(frame));
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      if (!operations.length) {
        assert.equal(line, "UNSWITCH-GUEST/1");
        operations.push("ready");
        child.stdin.write("P+\n");
        send({ op: "start", model: { id: "fixture", provider: "fixture", api: "fixture" },
          tools: [], messages: [], systemPrompt: "fixture", mode: { type: "prompt", content: "hello" } });
        continue;
      }
      assert.equal(line[0], "P");
      const { op } = JSON.parse(line.slice(1));
      operations.push(op);
      if (op === "generate") {
        send({ op: "reply", value: { role: "assistant", content: [{ type: "text", text: "hello" }],
          stopReason: "stop", timestamp: 1 } });
      } else if (op === "done") child.stdin.end();
      else assert.equal(op, "user");
    }
  } finally {
    child.stdin.end();
    await child.shutdownComplete;
    clearTimeout(deadline);
  }
  assert.deepEqual(operations, ["ready", "user", "generate", "done"]);
  assert.equal(child.exitCode, 0);
}

async function runWorker() {
  assert.equal(process.platform, "linux");
  assert.match(release(), /microsoft-standard/i);
  assert.equal(process.env.NODE_ENV, "production");
  const dir = process.env.UNSWITCH_DATA_DIR;
  assert.equal(dir, join(process.cwd(), "..", "data"));
  mkdirSync(dir, { mode: 0o700 });
  mkdirSync(join(dir, "broker-private"), { mode: 0o700 });
  const { prepareChildVolumes } = await import("../server/broker/child-volumes.ts");
  const { launchGuest } = await import("../server/guest/launch.ts");
  const volumes = prepareChildVolumes(dir, randomBytes(32));
  try {
    await checkPiTurn(launchGuest(dir));
    assert.equal(statfsSync(join(dir, "child-work")).type, 0x65735546, "Expected the encrypted FUSE work mount");
    console.log("Windows WSL completed an isolated Pi turn with encrypted storage.");
  } finally {
    volumes.close();
  }
}

if (import.meta.main) {
  if (process.argv[2] === "--worker") await runWorker();
  else runInWsl();
}
