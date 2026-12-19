import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { syncPolicyBridge } from "./generate-policy-bridge.mjs";
import { syncPolicyRules } from "./generate-policy-rules.mjs";
import { scanTextForPii } from "./pii-guard.mjs";
import { requirePolicyRustToolchain } from "./policy-rust-toolchain.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST = path.join(ROOT, "rust/Cargo.toml");
const TARGET_DIR = path.join(ROOT, "rust/target");
const BUILT_WASM = path.join(TARGET_DIR, "wasm32-unknown-unknown/release/unswitch_policy.wasm");
const TARGET_WASM = path.join(ROOT, "server/security/policy-kernel.wasm");
const TARGET_SHA = path.join(ROOT, "server/security/policy-kernel.sha256");

function cargoEnv(baseEnv) {
  // Even stripped Rust binaries include source locations in panic messages.
  // Cargo's encoded form keeps each remapping intact when paths contain spaces.
  const flags = baseEnv.CARGO_ENCODED_RUSTFLAGS?.split("\x1f") ?? (baseEnv.RUSTFLAGS ?? "").split(/\s+/);
  const prefixes = [
    [os.homedir(), "/build-host"],
    [baseEnv.CARGO_HOME || path.join(os.homedir(), ".cargo"), "/cargo"],
    [baseEnv.RUSTUP_HOME || path.join(os.homedir(), ".rustup"), "/rustup"],
    [ROOT, "/workspace"],
  ];
  for (const [from, to] of prefixes) {
    flags.push(`--remap-path-prefix=${path.resolve(ROOT, from)}=${to}`);
  }
  return { ...baseEnv, CARGO_ENCODED_RUSTFLAGS: flags.filter(Boolean).join("\x1f") };
}

function sha256Hex(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

const checkOnly = process.argv.includes("--check");
syncPolicyRules(checkOnly);
syncPolicyBridge(checkOnly);

const toolchain = requirePolicyRustToolchain({ requireWasmTarget: true });
execFileSync(
  toolchain.cargo,
  ["build", "--manifest-path", MANIFEST, "-p", "unswitch-policy", "--target", "wasm32-unknown-unknown",
    "--target-dir", TARGET_DIR, "--release", "--locked", "--offline"],
  { cwd: path.join(ROOT, "rust"), stdio: "inherit", env: cargoEnv(toolchain.env) },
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
