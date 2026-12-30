// Builds server/voice/tinyasr.wasm from one exact commit of https://github.com/dkaraush/tinyasr.
// That commit is the first under Apache-2.0; earlier ones are GPL. It has no other Rust packages.
//
// Usage: npm run build:tinyasr [-- --check]

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { requirePolicyRustToolchain } from "./policy-rust-toolchain.mjs";

const SOURCE = "https://github.com/dkaraush/tinyasr.git";
const COMMIT = "c2e03f26442ab2e4b9e14c3919a85eede2f86d84";
const WASM = fileURLToPath(new URL("../server/voice/tinyasr.wasm", import.meta.url));
const DIGEST = fileURLToPath(new URL("../server/voice/tinyasr.sha256", import.meta.url));

const { cargo, env } = requirePolicyRustToolchain({ requireWasmTarget: true });
const dir = realpathSync(mkdtempSync(join(tmpdir(), "tinyasr-"))), source = join(dir, "tinyasr");
try {
  // Cargo mixes the path of a package into its symbols, except inside a workspace. With one, every folder builds the same file.
  mkdirSync(source);
  writeFileSync(join(dir, "Cargo.toml"), `[workspace]
resolver = "3"
members = ["tinyasr", "tinyasr/web/wasm"]

[profile.release]
opt-level = 3
lto = "fat"
codegen-units = 1
panic = "abort"
`);
  const git = (...args) => execFileSync("git", ["-C", source, ...args], { stdio: ["ignore", "ignore", "inherit"] });
  git("init", "-q");
  git("remote", "add", "origin", SOURCE);
  // The repository also holds more than a gigabyte of models, so only the code is fetched.
  git("sparse-checkout", "set", "--no-cone", "/Cargo.toml", "/src/", "/web/wasm/");
  git("fetch", "-q", "--depth", "1", "--filter=blob:none", "origin", COMMIT);
  git("checkout", "-q", "FETCH_HEAD");

  // Panic messages name source files. Keep the folders of this computer out of them.
  const flags = [
    "-Ctarget-feature=+simd128,+relaxed-simd",
    `--remap-path-prefix=${homedir()}=/build-host`,
    `--remap-path-prefix=${env.CARGO_HOME || join(homedir(), ".cargo")}=/cargo`,
    `--remap-path-prefix=${env.RUSTUP_HOME || join(homedir(), ".rustup")}=/rustup`,
    `--remap-path-prefix=${dir}=/tinyasr`,
  ];
  execFileSync(cargo, ["build", "--release", "--offline", "-p", "tinyasr-web", "--target", "wasm32-unknown-unknown"], {
    cwd: dir, stdio: "inherit", env: { ...env, CARGO_ENCODED_RUSTFLAGS: flags.join("\x1f") },
  });
  const built = readFileSync(join(dir, "target/wasm32-unknown-unknown/release/tinyasr_web.wasm"));
  if (built.includes(homedir())) throw new Error("tinyasr.wasm names a folder of this computer. Check the path remappings.");
  const digest = createHash("sha256").update(built).digest("hex");
  if (!process.argv.includes("--check")) {
    writeFileSync(WASM, built);
    writeFileSync(DIGEST, `${digest}  tinyasr.wasm\n`);
  } else if (!built.equals(readFileSync(WASM))) {
    throw new Error("server/voice/tinyasr.wasm is not what the pinned source builds. Run: npm run build:tinyasr");
  }
  console.log(`tinyasr.wasm: ${built.length} bytes, sha256 ${digest}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
