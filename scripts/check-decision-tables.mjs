import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { requirePolicyRustToolchain } from "./policy-rust-toolchain.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SUMMARY_FILE = path.join(ROOT, "formal/decision-tables.json");
const TARGET_DIR = path.join(ROOT, "rust/target");
const toolchain = requirePolicyRustToolchain();

function runDecisionTables(manifestPath, targetDir, cliArgs) {
  return execFileSync(
    toolchain.cargo,
    [
      "run",
      "--quiet",
      "--manifest-path",
      manifestPath,
      "-p",
      "unswitch-policy",
      "--features",
      "cli",
      "--bin",
      "decision-tables",
      "--release",
      "--locked",
      "--offline",
      "--",
      ...cliArgs,
    ],
    {
      cwd: path.dirname(manifestPath),
      encoding: "utf8",
      env: { ...toolchain.env, ...(targetDir ? { CARGO_TARGET_DIR: targetDir } : {}) },
      maxBuffer: 16 * 1024 * 1024,
    },
  );
}

function appendStepSummary(markdown) {
  if (!process.env.GITHUB_STEP_SUMMARY) return;
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown.trimEnd()}\n\n`, "utf8");
}

function gitShow(rev, relPath) {
  try {
    return execFileSync("git", ["show", `${rev}:${relPath}`], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
}

function gitMergeBase(ref) {
  try {
    return execFileSync("git", ["merge-base", ref, "HEAD"], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

function formatSummaryMarkdown(summaryText, note) {
  const parsed = JSON.parse(summaryText);
  const lines = ["### Exhaustive decision-table summary", ""];
  if (note) lines.push(note, "");
  lines.push("| Core | Total inputs | SHA-256 |", "|---|---:|---|");
  for (const [name, core] of Object.entries(parsed.cores ?? {})) {
    lines.push(`| \`${name}\` | ${core.totalInputs} | \`${core.sha256}\` |`);
  }
  return lines.join("\n");
}

const args = process.argv.slice(2);
const update = args.includes("--update");
const diffBaseIdx = args.indexOf("--diff-base");
const diffBaseRef = diffBaseIdx !== -1 ? args[diffBaseIdx + 1] : undefined;

if (diffBaseIdx !== -1) {
  if (!diffBaseRef) {
    console.error("Missing ref after --diff-base.");
    process.exit(2);
  }
  const mergeBase = gitMergeBase(diffBaseRef);
  if (!mergeBase) {
    const msg = `Merge base unavailable for ${diffBaseRef}; skipping decision-table diff.`;
    console.log(msg);
    process.exit(0);
  }
  const baseCli = gitShow(mergeBase, "rust/policy-kernel/src/bin/decision_tables.rs");
  const baseSummary = gitShow(mergeBase, "formal/decision-tables.json");
  if (!baseCli || !baseSummary) {
    const headSummary = fs.existsSync(SUMMARY_FILE)
      ? fs.readFileSync(SUMMARY_FILE, "utf8")
      : runDecisionTables(path.join(ROOT, "rust/Cargo.toml"), TARGET_DIR, ["summary"]);
    const report = formatSummaryMarkdown(
      headSummary,
      `Merge base \`${mergeBase.slice(0, 12)}\` predates exhaustive decision tables; showing current baseline.`,
    );
    console.log(report);
    appendStepSummary(report);
    process.exit(0);
  }
  const headSummary = fs.existsSync(SUMMARY_FILE)
    ? fs.readFileSync(SUMMARY_FILE, "utf8")
    : runDecisionTables(path.join(ROOT, "rust/Cargo.toml"), TARGET_DIR, ["summary"]);
  if (baseSummary === headSummary) {
    const msg = `Decision tables unchanged against merge base ${mergeBase.slice(0, 12)}.`;
    console.log(msg);
    appendStepSummary(`### Policy kernel decision-table diff\n\n${msg}`);
    process.exit(0);
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-dt-diff-"));
  try {
    const baseRepo = path.join(tmp, "base");
    const baseTarget = path.join(tmp, "base-target");
    const baseOut = path.join(tmp, "base-out");
    const headOut = path.join(tmp, "head-out");
    fs.mkdirSync(baseRepo, { recursive: true });
    const archive = execFileSync("git", ["archive", "--format=tar", mergeBase, "rust"], {
      cwd: ROOT,
      maxBuffer: 64 * 1024 * 1024,
    });
    execFileSync("tar", ["-xf", "-", "-C", baseRepo], { input: archive });
    runDecisionTables(path.join(baseRepo, "rust/Cargo.toml"), baseTarget, ["dump", baseOut]);
    runDecisionTables(path.join(ROOT, "rust/Cargo.toml"), TARGET_DIR, ["dump", headOut]);
    const report = runDecisionTables(path.join(ROOT, "rust/Cargo.toml"), TARGET_DIR, ["diff", baseOut, headOut]);
    console.log(report.trimEnd());
    appendStepSummary(report);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  process.exit(0);
}

const generated = runDecisionTables(path.join(ROOT, "rust/Cargo.toml"), TARGET_DIR, ["summary"]);
if (update) {
  fs.mkdirSync(path.dirname(SUMMARY_FILE), { recursive: true });
  fs.writeFileSync(SUMMARY_FILE, generated, "utf8");
  console.log(`Updated ${path.relative(ROOT, SUMMARY_FILE)}.`);
} else {
  if (!fs.existsSync(SUMMARY_FILE)) {
    console.error("Missing formal/decision-tables.json. Run: npm run update:decision-tables");
    process.exit(1);
  }
  const committed = fs.readFileSync(SUMMARY_FILE, "utf8");
  if (committed !== generated) {
    console.error("Decision table drift detected in formal/decision-tables.json. Run: npm run update:decision-tables");
    process.exit(1);
  }
  console.log("Exhaustive decision tables verified against formal/decision-tables.json.");
}
