import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolvePolicyRustToolchain } from "./policy-rust-toolchain.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUST_DIR = path.join(ROOT, "rust");

function resolveBin(name) {
  const exe = process.platform === "win32" ? `${name}.exe` : name;
  const cargoHome = path.join(os.homedir(), ".cargo", "bin", exe);
  if (fs.existsSync(cargoHome)) return cargoHome;
  const sep = process.platform === "win32" ? ";" : ":";
  for (const dir of (process.env.PATH ?? "").split(sep)) {
    if (!dir) continue;
    const candidate = path.join(dir, exe);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function runChecked(cmd, args, cwd, env) {
  const res = spawnSync(cmd, args, { cwd, env, stdio: "inherit" });
  if (res.error) throw res.error;
  if (res.status !== 0) process.exit(res.status ?? 1);
}

function skip(reason) {
  console.log(`Skipping policy kernel checks: ${reason}`);
  process.exit(0);
}

const toolchain = resolvePolicyRustToolchain();
if (!toolchain.ok) skip(toolchain.reason);

const testProbe = spawnSync(toolchain.cargo, ["test", "--locked", "--offline", "--no-run"], {
  cwd: RUST_DIR,
  env: toolchain.env,
  encoding: "utf8",
});
if (testProbe.error || testProbe.status !== 0) {
  skip("offline Rust crates or native test build unavailable.");
}

runChecked(toolchain.cargo, ["test", "--locked", "--offline"], RUST_DIR, toolchain.env);
runChecked(process.execPath, [path.join(ROOT, "scripts/check-decision-tables.mjs"), "--check"], ROOT, toolchain.env);

if (process.platform === "darwin" && process.arch === "arm64") {
  if (toolchain.hasWasmTarget) {
    runChecked(process.execPath, [path.join(ROOT, "scripts/build-policy-kernel.mjs"), "--check"], ROOT, toolchain.env);
  } else {
    console.log("Skipping WASM byte-identity check: wasm32-unknown-unknown target not installed.");
  }
} else {
  console.log(`Skipping WASM byte-identity check on ${process.platform}/${process.arch} (pinned to darwin/arm64).`);
}

if (process.env.UNSWITCH_SKIP_KANI === "1") {
  console.log("Skipping Kani proofs (UNSWITCH_SKIP_KANI=1).");
} else {
  const kaniHome = path.join(os.homedir(), ".kani");
  let kaniReadable = false;
  try {
    fs.accessSync(kaniHome, fs.constants.R_OK);
    kaniReadable = true;
  } catch {
    kaniReadable = false;
  }
  const hasKani = Boolean(resolveBin("cargo-kani"));
  if (hasKani && kaniReadable) {
    runChecked(process.execPath, [path.join(ROOT, "scripts/verify-policy-kernel.mjs")], ROOT, toolchain.baseEnv);
  } else if (!hasKani) {
    console.log("Skipping Kani proofs: cargo-kani not installed.");
  } else {
    console.log("Skipping Kani proofs: ~/.kani is not readable in this environment.");
  }
}
