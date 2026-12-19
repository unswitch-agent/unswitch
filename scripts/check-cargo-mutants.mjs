import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { requirePolicyRustToolchain } from "./policy-rust-toolchain.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUST_DIR = path.join(ROOT, "rust");

function resolveCargoMutants(env) {
  const exe = process.platform === "win32" ? "cargo-mutants.exe" : "cargo-mutants";
  const cargoHome = path.join(os.homedir(), ".cargo", "bin", exe);
  if (fs.existsSync(cargoHome)) return cargoHome;
  const sep = process.platform === "win32" ? ";" : ":";
  for (const dir of (env.PATH ?? "").split(sep)) {
    if (!dir) continue;
    const candidate = path.join(dir, exe);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

const toolchain = requirePolicyRustToolchain();
const mutantsBin = resolveCargoMutants(toolchain.env);
if (!mutantsBin) {
  console.error("Missing cargo-mutants. Install it with: cargo install --locked cargo-mutants --version 27.1.0");
  process.exit(1);
}

const jobs = Math.max(1, Math.min(4, os.availableParallelism()));
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-cargo-mutants-"));
try {
  // decision_tables::tests is not mutated by rust/.cargo/mutants.toml and is already verified by check:policy-kernel.
  const res = spawnSync(
    toolchain.cargo,
    [
      "mutants",
      "--manifest-path",
      path.join(RUST_DIR, "Cargo.toml"),
      "--config",
      path.join(RUST_DIR, ".cargo/mutants.toml"),
      "-p",
      "unswitch-policy",
      "--no-shuffle",
      "--jobs",
      String(jobs),
      "--output",
      tmpDir,
      "--cargo-arg=--locked",
      "--cargo-arg=--offline",
      "--cargo-arg=--lib",
      "--",
      "--",
      "--skip",
      "decision_tables::",
    ],
    {
      cwd: RUST_DIR,
      env: { ...toolchain.env, CARGO_PROFILE_DEV_DEBUG: "0", CARGO_PROFILE_TEST_DEBUG: "0" },
      stdio: "inherit",
    },
  );
  if (res.error) throw res.error;

  const outcomesPath = path.join(tmpDir, "mutants.out", "outcomes.json");
  if (!fs.existsSync(outcomesPath)) {
    console.error(`Missing cargo-mutants outcomes report at ${outcomesPath}.`);
    process.exit(res.status || 1);
  }
  const outcomes = JSON.parse(fs.readFileSync(outcomesPath, "utf8"));
  const caught = Number(outcomes.caught ?? 0);
  const missed = Number(outcomes.missed ?? 0);
  const timeout = Number(outcomes.timeout ?? 0);
  const unviable = Number(outcomes.unviable ?? 0);
  console.log(`cargo-mutants summary: caught=${caught}, missed=${missed}, timeout=${timeout}, unviable=${unviable}`);
  if (res.status !== 0 || caught <= 0 || missed !== 0 || timeout !== 0) {
    if (missed > 0 || timeout > 0) {
      const survivors = (outcomes.outcomes ?? []).filter(o => o?.summary === "MissedMutant" || o?.summary === "Timeout");
      for (const s of survivors) {
        const desc = s?.scenario?.Mutant?.name ?? JSON.stringify(s?.scenario ?? s);
        console.error(`SURVIVOR [${s.summary}]: ${desc}`);
      }
    }
    process.exit(res.status || 1);
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
