import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const QUINT_DIR = path.join(ROOT, "formal/quint");

const SPECS = [
  {
    file: "permission_commit.qnt",
    invariants: [
      "noUnpersistedIncrease",
      "restrictionsSurviveFailure",
      "withdrawalConsistentOrErrored",
    ],
  },
  {
    file: "vault_removal_journal.qnt",
    invariants: [
      "removedNeverResurrectsAfterJournal",
      "lockedVaultNeverWrites",
      "generationRotatesOnReplace",
    ],
  },
  {
    file: "account_recovery.qnt",
    invariants: [
      "noUnconsentedRetainedAccountActive",
      "replacedAccountInvalidatesGrants",
      "healthNeverOverridesUserDisabled",
    ],
  },
  {
    file: "live_owner_leases.qnt",
    invariants: [
      "singleClaimOnly",
      "onlyOwningTabExtends",
      "shareResultsRequiresDelegation",
      "boundedGrants",
    ],
  },
];

function resolveQuintBin() {
  const configured = process.env.UNSWITCH_QUINT_BIN?.trim();
  if (configured) return configured;
  return "quint";
}

function runQuint(bin, args) {
  try {
    return execFileSync(bin, args, {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    const e = err;
    if (e && typeof e === "object" && "code" in e && e.code === "ENOENT") {
      console.error("Quint CLI not found. Install Quint with: npm install -g @informalsystems/quint@0.35.0");
      process.exit(1);
    }
    const stdout = e && typeof e === "object" && "stdout" in e ? String(e.stdout ?? "") : "";
    const stderr = e && typeof e === "object" && "stderr" in e ? String(e.stderr ?? "") : "";
    console.error(`Command failed: ${bin} ${args.join(" ")}`);
    if (stdout) console.error(stdout);
    if (stderr) console.error(stderr);
    process.exit(1);
  }
}

const quintBin = resolveQuintBin();
const maxSamples = process.env.QUINT_MAX_SAMPLES || "1000";
const maxSteps = process.env.QUINT_MAX_STEPS || "25";

for (const spec of SPECS) {
  const absPath = path.join(QUINT_DIR, spec.file);
  if (!fs.existsSync(absPath)) {
    console.error(`Missing Quint specification: ${absPath}`);
    process.exit(1);
  }
  console.log(`Typechecking formal/quint/${spec.file}...`);
  runQuint(quintBin, ["typecheck", absPath]);

  for (const inv of spec.invariants) {
    console.log(`  Verifying invariant ${inv} (${maxSamples} traces x ${maxSteps} steps)...`);
    runQuint(quintBin, [
      "run",
      "--backend=typescript",
      `--max-samples=${maxSamples}`,
      `--max-steps=${maxSteps}`,
      `--invariant=${inv}`,
      absPath,
    ]);
  }
}

console.log(`Verified ${SPECS.length} Quint specifications (${SPECS.reduce((n, s) => n + s.invariants.length, 0)} invariants).`);
