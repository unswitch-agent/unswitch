import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scanTextForPii } from "./pii-guard.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const QUINT_DIR = path.join(ROOT, "formal/quint");
const TRACES_DIR = path.join(QUINT_DIR, "traces");
const TRACE_SEED = "0x51a7";
const TRACE_COUNT = 5;
const TRACE_STEPS = 25;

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
function positiveLimit(name, fallback) {
  const raw = process.env[name] ?? String(fallback);
  if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    throw new Error(`${name} must be a positive integer.`);
  }
  return raw;
}

const maxSamples = positiveLimit("QUINT_MAX_SAMPLES", 1000);
const maxSteps = positiveLimit("QUINT_MAX_STEPS", 25);
const seed = process.env.QUINT_SEED || "0x51a7";
const updateTraces = process.argv.includes("--update-traces");

function normalizeTrace(rawJson, relSource, relTracePath) {
  const parsed = JSON.parse(rawJson);
  if (parsed && typeof parsed === "object" && parsed["#meta"] && typeof parsed["#meta"] === "object") {
    parsed["#meta"].source = relSource;
    delete parsed["#meta"].timestamp;
    delete parsed["#meta"].description;
  }
  const normalized = `${JSON.stringify(parsed, null, 2)}\n`;
  if (normalized.includes(os.homedir()) || scanTextForPii(normalized, relTracePath).length) {
    throw new Error(`Normalized Quint trace ${relTracePath} contains local paths or personal data.`);
  }
  return normalized;
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-quint-traces-"));
try {
  for (const spec of SPECS) {
    const absPath = path.join(QUINT_DIR, spec.file);
    if (!fs.existsSync(absPath)) {
      console.error(`Missing Quint specification: ${absPath}`);
      process.exit(1);
    }
    console.log(`Testing formal/quint/${spec.file}...`);
    // quint test typechecks the spec and fails if no deterministic scenarios match.
    console.log(runQuint(quintBin, ["test", absPath, "--backend=typescript", "--max-samples=1", `--seed=${seed}`]).trim());
    console.log(`  Sampling up to ${maxSamples} traces of ${maxSteps} steps with seed ${seed}`);
    console.log(`  Checking ${spec.invariants.join(", ")}`);
    runQuint(quintBin, [
      "run",
      absPath,
      "--backend=typescript",
      `--seed=${seed}`,
      `--max-samples=${maxSamples}`,
      `--max-steps=${maxSteps}`,
      "--invariants",
      ...spec.invariants,
    ]);

    const modName = spec.file.replace(/\.qnt$/, "");
    const outPattern = path.join(tmpDir, `${modName}_{seq}.itf.json`);
    runQuint(quintBin, [
      "run",
      absPath,
      "--backend=typescript",
      `--seed=${TRACE_SEED}`,
      `--max-samples=${TRACE_COUNT}`,
      `--n-traces=${TRACE_COUNT}`,
      `--max-steps=${TRACE_STEPS}`,
      `--out-itf=${outPattern}`,
      "--invariants",
      ...spec.invariants,
    ]);
    if (updateTraces) fs.mkdirSync(TRACES_DIR, { recursive: true });
    for (let i = 0; i < TRACE_COUNT; i++) {
      const genPath = path.join(tmpDir, `${modName}_${i}.itf.json`);
      if (!fs.existsSync(genPath)) {
        throw new Error(`Expected Quint to emit ${genPath}`);
      }
      const targetName = `${modName}_${i}.itf.json`;
      const targetPath = path.join(TRACES_DIR, targetName);
      const relTrace = `formal/quint/traces/${targetName}`;
      const normalized = normalizeTrace(fs.readFileSync(genPath, "utf8"), `formal/quint/${spec.file}`, relTrace);
      if (updateTraces) {
        fs.writeFileSync(targetPath, normalized, "utf8");
      } else {
        if (!fs.existsSync(targetPath)) {
          console.error(`Missing committed Quint trace: ${relTrace}. Run: npm run check:formal -- --update-traces`);
          process.exit(1);
        }
        const committed = fs.readFileSync(targetPath, "utf8");
        if (committed !== normalized) {
          console.error(`Quint trace drift detected in ${relTrace}. Run: npm run check:formal -- --update-traces`);
          process.exit(1);
        }
      }
    }
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

const count = SPECS.reduce((n, s) => n + s.invariants.length, 0);
const traceTotal = SPECS.length * TRACE_COUNT;
console.log(
  `Quint scenarios passed. Bounded simulation found no violations of ${count} invariants across ${SPECS.length} models (${traceTotal} ITF traces ${updateTraces ? "updated" : "verified"}).`,
);
