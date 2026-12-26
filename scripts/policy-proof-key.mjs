// Hashes everything that can change the result of the long policy checks, so CI can skip them
// when the same inputs already passed. Throws when it cannot be sure, and CI then runs them.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The npm scripts CI may skip. Their commands in package.json are part of the hash. */
export const LONG_POLICY_CHECKS = ["check:mutations", "check:cargo-mutants", "verify:policy-kernel"];

// verify:policy-kernel also reads production code, tests and SECURITY.md to compare them with the
// evidence registry. They change in most commits and cannot change a proof, so they are not listed:
// CI repeats that comparison with check-policy-evidence.mjs whenever it skips the proofs.
export const POLICY_PROOF_INPUTS = [
  "rust", // The crate, generated rules, lockfile, compiler pin and list of functions to mutate.
  "formal/invariants.json", // Which proofs and mutations are required.
  "formal/decision-tables.json",
  "scripts/check-cargo-mutants.mjs",
  "scripts/check-policy-evidence.mjs",
  "scripts/check-policy-mutations.mjs",
  "scripts/policy-proof-key.mjs",
  "scripts/policy-rust-toolchain.mjs",
  "scripts/verify-policy-kernel.mjs",
  ".github/workflows/ci.yml", // The runner, the Node, Rust, cargo-mutants and Kani versions, and the commands.
  ".gitignore", // cargo-mutants leaves ignored files out of the copy it tests.
];

// Cargo, rustup and npm would read these if someone added them.
const OPTIONAL_INPUTS = [".cargo", ".npmrc", "rust-toolchain", "rust-toolchain.toml"];

const sha256 = data => createHash("sha256").update(data).digest("hex");

/** Rust can read files outside rust/ while compiling, and the hash would miss them. */
function readsOutsideCrate(file, text) {
  if (/(?:^|\/)build\.rs$/.test(file)) return true;
  if (file.endsWith(".toml")) return /\bbuild\s*=|\bpath\s*=\s*["'](?:\/|[^"']*\.\.)/.test(text);
  return file.endsWith(".rs") &&
    /\binclude(?:_str|_bytes)?!\s*[([{]\s*(?!"[^"/\\]+"\s*[)\]}])|\bpath\s*=\s*r?#*"(?:\/|[^"]*\.\.)/.test(text);
}

export function policyProofKey(root) {
  const listed = execFileSync("git", ["ls-files", "--stage", "-z", "--", ...POLICY_PROOF_INPUTS, ...OPTIONAL_INPUTS],
    { cwd: root, encoding: "utf8" });
  const files = listed.split("\0").filter(Boolean).map(entry => {
    const [info, file] = entry.split("\t");
    const [mode, , stage] = info.split(" ");
    if (!mode.startsWith("100") || stage !== "0") throw new Error(`${file} is not a regular committed file.`);
    const data = readFileSync(join(root, file));
    if (file.startsWith("rust/") && readsOutsideCrate(file, data.toString("utf8"))) {
      throw new Error(`${file} can read files outside rust/.`);
    }
    return [file, mode, sha256(data)];
  });
  for (const input of POLICY_PROOF_INPUTS) {
    if (!files.some(([file]) => file === input || file.startsWith(input + "/"))) throw new Error(`Missing input ${input}.`);
  }
  const { scripts } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  for (const name of LONG_POLICY_CHECKS) if (!scripts[name]) throw new Error(`Missing npm script ${name}.`);
  const commands = Object.entries(scripts).filter(([name]) => LONG_POLICY_CHECKS.includes(name.replace(/^(?:pre|post)/, "")));
  return sha256(JSON.stringify({ files, commands }));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(policyProofKey(process.cwd()));
}
