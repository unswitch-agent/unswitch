import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { syncPolicyRules } from "./generate-policy-rules.mjs";
import { scanTextForPii } from "./pii-guard.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST = path.join(ROOT, "rust/Cargo.toml");
const TARGET_DIR = path.join(ROOT, "rust/target");
const BUILT_WASM = path.join(TARGET_DIR, "wasm32-unknown-unknown/release/unswitch_policy.wasm");
const TARGET_WASM = path.join(ROOT, "server/security/policy-kernel.wasm");
const TARGET_SHA = path.join(ROOT, "server/security/policy-kernel.sha256");

function cargoEnv() {
  const cargoBin = path.join(os.homedir(), ".cargo", "bin");
  const currentPath = process.env.PATH ?? "";
  const sep = process.platform === "win32" ? ";" : ":";
  const parts = currentPath.split(sep).filter(Boolean);
  const nextPath = parts.includes(cargoBin) ? currentPath : [cargoBin, ...parts].join(sep);
  // Even stripped Rust binaries include source locations in panic messages.
  // Cargo's encoded form keeps each remapping intact when paths contain spaces.
  const flags = process.env.CARGO_ENCODED_RUSTFLAGS?.split("\x1f") ?? (process.env.RUSTFLAGS ?? "").split(/\s+/);
  const prefixes = [
    [os.homedir(), "/build-host"],
    [process.env.CARGO_HOME || path.join(os.homedir(), ".cargo"), "/cargo"],
    [process.env.RUSTUP_HOME || path.join(os.homedir(), ".rustup"), "/rustup"],
    [ROOT, "/workspace"],
  ];
  for (const [from, to] of prefixes) {
    flags.push(`--remap-path-prefix=${path.resolve(ROOT, from)}=${to}`);
  }
  return { ...process.env, PATH: nextPath, CARGO_ENCODED_RUSTFLAGS: flags.filter(Boolean).join("\x1f") };
}

function resolveCargoBin() {
  const exe = process.platform === "win32" ? "cargo.exe" : "cargo";
  const cargoHome = path.join(os.homedir(), ".cargo", "bin", exe);
  if (fs.existsSync(cargoHome)) return cargoHome;
  const sep = process.platform === "win32" ? ";" : ":";
  for (const dir of (process.env.PATH ?? "").split(sep)) {
    if (!dir) continue;
    const candidate = path.join(dir, exe);
    if (fs.existsSync(candidate)) return candidate;
  }
  return exe;
}

function sha256Hex(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

const checkOnly = process.argv.includes("--check");
syncPolicyRules(checkOnly);

execFileSync(
  resolveCargoBin(),
  ["build", "--manifest-path", MANIFEST, "-p", "unswitch-policy", "--target", "wasm32-unknown-unknown",
    "--target-dir", TARGET_DIR, "--release", "--locked", "--offline"],
  { cwd: ROOT, stdio: "inherit", env: cargoEnv() },
);

const builtBytes = fs.readFileSync(BUILT_WASM);
if (builtBytes.includes(os.homedir() + path.sep) || scanTextForPii(builtBytes.toString("utf8"), path.relative(ROOT, TARGET_WASM)).length) {
  throw new Error("Policy kernel WASM contains local paths or personal data. Check the compiler path remappings.");
}
const builtHash = sha256Hex(builtBytes);

if (checkOnly) {
  if (!fs.existsSync(TARGET_WASM) || !fs.existsSync(TARGET_SHA)) {
    console.error("Missing server/security/policy-kernel.wasm or policy-kernel.sha256. Run: npm run build:policy-kernel");
    process.exit(1);
  }
  const committedBytes = fs.readFileSync(TARGET_WASM);
  const committedHash = sha256Hex(committedBytes);
  const recordedSha = fs.readFileSync(TARGET_SHA, "utf8").trim().split(/\s+/)[0] ?? "";
  if (!builtBytes.equals(committedBytes) || committedHash !== recordedSha) {
    console.error(`Policy kernel WASM drift detected (built=${builtHash}, committed=${committedHash}, sha=${recordedSha}). Run: npm run build:policy-kernel`);
    process.exit(1);
  }
  console.log(`Policy kernel WASM verified (${builtBytes.length} bytes, sha256=${builtHash}).`);
} else {
  fs.writeFileSync(TARGET_WASM, builtBytes);
  fs.writeFileSync(TARGET_SHA, `${builtHash}  policy-kernel.wasm\n`, "utf8");
  console.log(`Built server/security/policy-kernel.wasm (${builtBytes.length} bytes, sha256=${builtHash}).`);
}
