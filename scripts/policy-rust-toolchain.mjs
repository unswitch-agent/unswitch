import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUST_DIR = path.join(ROOT, "rust");
const TOOLCHAIN_FILE = path.join(RUST_DIR, "rust-toolchain.toml");

function withCargoPath() {
  const cargoBin = path.join(os.homedir(), ".cargo", "bin");
  const currentPath = process.env.PATH ?? "";
  const sep = process.platform === "win32" ? ";" : ":";
  const parts = currentPath.split(sep).filter(Boolean);
  const nextPath = parts.includes(cargoBin) ? currentPath : [cargoBin, ...parts].join(sep);
  return { ...process.env, PATH: nextPath };
}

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

function readPinnedChannel() {
  const text = fs.readFileSync(TOOLCHAIN_FILE, "utf8");
  const m = text.match(/^\s*channel\s*=\s*"([^"]+)"/m);
  if (!m) throw new Error("Missing pinned channel in rust/rust-toolchain.toml.");
  return m[1];
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseInstalledToolchains(stdout) {
  const entries = [];
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const name = line.split(/\s+/)[0];
    const preferred = line.includes("(default)") || line.includes("(active, default)") || line.includes("(active)");
    entries.push({ name, preferred });
  }
  entries.sort((a, b) => Number(b.preferred) - Number(a.preferred));
  return entries.map(e => e.name);
}

export function resolvePolicyRustToolchain({ requireWasmTarget = false } = {}) {
  const baseEnv = withCargoPath();
  const pinned = readPinnedChannel();
  const cargo = resolveBin("cargo");
  const rustc = resolveBin("rustc");
  const rustup = resolveBin("rustup");
  if (!cargo || !rustc) {
    return { ok: false, reason: "cargo/rustc not installed.", pinned, cargo, env: baseEnv, baseEnv, hasWasmTarget: false };
  }

  const versionRe = new RegExp(`^rustc ${escapeRegExp(pinned)}\\b`);
  if (!rustup) {
    const ver = spawnSync(rustc, ["--version"], { cwd: ROOT, env: baseEnv, encoding: "utf8" });
    if (ver.error || ver.status !== 0 || !versionRe.test(ver.stdout.trim())) {
      return { ok: false, reason: `active rustc does not match pinned ${pinned}.`, pinned, cargo, env: baseEnv, baseEnv, hasWasmTarget: false };
    }
    return {
      ok: true,
      pinned,
      cargo,
      toolchain: pinned,
      hasWasmTarget: false,
      env: baseEnv,
      baseEnv,
    };
  }

  const list = spawnSync(rustup, ["toolchain", "list"], { cwd: ROOT, env: baseEnv, encoding: "utf8" });
  if (list.error || list.status !== 0) {
    return { ok: false, reason: "unable to inspect installed rustup toolchains.", pinned, cargo, env: baseEnv, baseEnv, hasWasmTarget: false };
  }

  const installed = parseInstalledToolchains(list.stdout);
  let matched = installed.find(name => name === pinned || name.startsWith(`${pinned}-`)) ?? null;
  let needsOverride = false;

  if (!matched) {
    for (const candidate of installed) {
      const ver = spawnSync(rustup, ["run", candidate, "rustc", "--version"], { cwd: ROOT, env: baseEnv, encoding: "utf8" });
      if (!ver.error && ver.status === 0 && versionRe.test(ver.stdout.trim())) {
        matched = candidate;
        needsOverride = true;
        break;
      }
    }
  }

  if (!matched) {
    return {
      ok: false,
      reason: `pinned Rust toolchain ${pinned} is not installed.`,
      pinned,
      cargo,
      env: baseEnv,
      baseEnv,
      hasWasmTarget: false,
    };
  }

  const targets = spawnSync(rustup, ["target", "list", "--installed", "--toolchain", matched], {
    cwd: ROOT,
    env: baseEnv,
    encoding: "utf8",
  });
  const hasWasmTarget = !targets.error && targets.status === 0 &&
    targets.stdout.split("\n").some(line => line.trim() === "wasm32-unknown-unknown");

  if (requireWasmTarget && !hasWasmTarget) {
    return {
      ok: false,
      reason: `wasm32-unknown-unknown target is not installed for Rust ${pinned}.`,
      pinned,
      cargo,
      toolchain: matched,
      env: needsOverride ? { ...baseEnv, RUSTUP_TOOLCHAIN: matched } : baseEnv,
      baseEnv,
      hasWasmTarget: false,
    };
  }

  return {
    ok: true,
    pinned,
    cargo,
    toolchain: matched,
    hasWasmTarget,
    env: needsOverride ? { ...baseEnv, RUSTUP_TOOLCHAIN: matched } : baseEnv,
    baseEnv,
  };
}

export function requirePolicyRustToolchain(opts) {
  const res = resolvePolicyRustToolchain(opts);
  if (!res.ok) {
    throw new Error(
      `${res.reason} Install it with: rustup toolchain install ${res.pinned} --profile minimal --target wasm32-unknown-unknown --no-self-update`,
    );
  }
  return res;
}
