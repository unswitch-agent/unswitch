import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifyPolicyEvidence } from "./check-policy-evidence.mjs";
import { requirePolicyRustToolchain } from "./policy-rust-toolchain.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const toolchain = requirePolicyRustToolchain();
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-kani-"));
const logPath = path.join(tmpDir, "kani.log");

try {
  const logStream = fs.createWriteStream(logPath, { encoding: "utf8" });
  const exitCode = await new Promise((resolve, reject) => {
    // Run from repo root without RUSTUP_TOOLCHAIN so cargo-kani uses its own bundled nightly toolchain.
    const child = spawn(
      toolchain.cargo,
      ["kani", "--manifest-path", "rust/Cargo.toml", "-p", "unswitch-policy", "--lib"],
      { cwd: ROOT, env: toolchain.baseEnv, stdio: ["ignore", "pipe", "pipe"] },
    );
    child.stdout.on("data", chunk => {
      process.stdout.write(chunk);
      logStream.write(chunk);
    });
    child.stderr.on("data", chunk => {
      process.stderr.write(chunk);
    });
    child.on("error", reject);
    child.on("close", code => {
      logStream.end(() => resolve(code ?? 1));
    });
  });

  if (exitCode !== 0) {
    process.exit(exitCode);
  }
  const summary = verifyPolicyEvidence({ kaniOutputPath: logPath });
  console.log(
    `Verified Kani output against formal/invariants.json: ` +
    `${summary.kaniVerified.succeeded}/${summary.kaniVerified.total} harnesses passed.`,
  );
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
