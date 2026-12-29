// Run only on the disposable Windows runner. No npm install is needed for the PR smoke test.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { verifySourceParity } from "../server/guest/verify-bundle.mjs";

// The release smoke test stages the app directly, bypassing the PowerShell
// bootstrap. Use the same compiler prerequisites as a fresh installation.
export function fileFilterSetup(installer) {
  const setup = installer.replaceAll("\r\n", "\n").match(/^    \$filterTools = @'\n([\s\S]*?)\n'@$/m)?.[1];
  assert.ok(setup, "Missing WSL file filter setup in install.ps1");
  return setup;
}

// A hung WSL service can leave its client or inherited pipes open. Bound the wait
// independently of process termination, including for both recovery commands.
export function runBounded(exe, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout = (stdout + chunk).slice(-65536); });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr = (stderr + chunk).slice(-1024); });
    const timer = setTimeout(() => {
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      reject(new Error(`${args[0]} timed out after ${timeoutMs}ms. ${stderr}`));
      child.kill("SIGKILL");
    }, timeoutMs);
    child.once("error", err => {
      clearTimeout(timer);
      reject(err);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error(`${args[0]} failed (${signal ?? code}). ${stderr}`));
    });
  });
}

/** The path of the WSL image for one architecture, after checking it against its digest. */
export async function verifiedArchive(dir, arch) {
  const archive = join(dir, `unswitch-wsl-${arch}.tar.gz`);
  const expected = readFileSync(archive + ".sha256", "utf8").trim().split(/\s+/)[0];
  assert.match(expected, /^[a-f0-9]{64}$/i);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(archive)) hash.update(chunk);
  assert.equal(hash.digest("hex"), expected.toLowerCase(), "WSL archive digest mismatch");
  return archive;
}

export async function importRuntime(temp, run) {
  const archive = await verifiedArchive(join(temp, "unswitch-guest"), "x64");
  for (let attempt = 1; attempt <= 2; attempt++) {
    const dir = mkdtempSync(join(temp, "unswitch-wsl-"));
    console.log(`WSL import attempt ${attempt}/2 (90s deadline)`);
    try {
      await run(["--import", "Unswitch", dir, archive, "--version", "2"], 90_000);
      return;
    } catch (error) {
      if (attempt === 2) throw error;
      console.warn("First import failed", error.message);
      for (const args of [["--unregister", "Unswitch"], ["--shutdown"]]) {
        try {
          await run(args, 10_000);
        } catch (cleanupError) {
          // A failed import may leave no registered distro. Still try the fresh directory.
          console.warn("WSL recovery", cleanupError.message);
        }
      }
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  assert.equal(process.platform, "win32");
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
  const exe = join(process.env.SystemRoot, "System32", "wsl.exe");
  const run = (args, ms) => runBounded(exe, args, ms);
  if (process.argv[2] === "import") {
    await importRuntime(process.env.RUNNER_TEMP, run);
  } else {
    assert.equal(process.argv[2], "verify");
    const prefix = ["-d", "Unswitch", "-u", "unswitch", "--exec"];
    const status = await run([...prefix, "/usr/local/libexec/unswitch-gondolin", "--status"], 60_000);
    await verifySourceParity(JSON.parse(status));
    await run([...prefix, "/usr/bin/pkill", "--version"], 15_000);
  }
}
