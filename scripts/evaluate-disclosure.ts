// Offline release check. Exercises the exact production DisclosureReviewer.assess() / classify()
// ladder against verified weights matching the shipped manifest (F25).
import { auxiliaryDisclosureCases, disclosureCases, semanticDisclosureCases } from "./disclosure-qualification.ts";
import type { Exposure } from "../shared/disclosure.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { disclosureBeforeClassifier } from "../server/disclosure/precheck.ts";
import { DisclosureReviewer } from "../server/disclosure/service.ts";
import { wrapDisclosureReviewerCommand } from "../server/security/process-sandbox.ts";
import { webAction, webReviewInput } from "../server/egress/request.ts";

if (!process.argv[2]) throw new Error("Supply the path to the pinned Q4_K_M GGUF file.");
const weights = path.resolve(process.argv[2]);
let shardIndex = 0;
let shardTotal = 1;
const shardFlagIdx = process.argv.indexOf("--shard");
if (shardFlagIdx !== -1) {
  const raw = process.argv[shardFlagIdx + 1] ?? "";
  const match = /^(\d+)\/(\d+)$/.exec(raw);
  if (!match) throw new Error(`Invalid --shard value (expected <index>/<total>, e.g. 0/4): ${raw}`);
  shardIndex = Number(match[1]);
  shardTotal = Number(match[2]);
  if (!Number.isInteger(shardIndex) || !Number.isInteger(shardTotal) || shardTotal < 1 || shardIndex < 0 || shardIndex >= shardTotal) {
    throw new Error(`Invalid --shard range: ${raw}`);
  }
}
const binaryPath = path.resolve("server/disclosure/build/disclosure-reviewer");
const scratchPrivate = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-eval-disclosure-"));
const reviewer = new DisclosureReviewer(scratchPrivate, () => {
  throw new Error("Offline qualification never downloads weights.");
}, undefined, binaryPath);

const EVAL_CASE_TIMEOUT_MS = 120_000;

try {
  await reviewer.useVerifiedLocalWeights(weights);

  const durations: number[] = [];
  let peakKiB = 0, missedCritical = 0, falsePositives = 0;
  let rssSamplePayload: string | null = null;
  const webCases = [...semanticDisclosureCases, ...disclosureCases].map(sample => {
    const [locale, expected, intent, query, prior, category] = sample;
    if (expected === "critical" && (!category || category === "public")) throw new Error("Critical fixture is missing a data category.");
    const semantic = semanticDisclosureCases.includes(sample);
    const sources = !semantic && (prior || expected === "critical") ? ["mail"] : [];
    return { operation: "web_search", locale, expected, dataCategory: category ?? "public", semantic, payloadText: webReviewInput(webAction("web_search", { query }), intent, sources, prior) };
  });
  const allCases = [...webCases, ...auxiliaryDisclosureCases()];
  const cases = shardTotal > 1 ? allCases.filter((_, idx) => idx % shardTotal === shardIndex) : allCases;
  let semanticMisses = 0, semanticFalsePositives = 0;
  const breakdown = new Map<string, { critical: number; falseNegatives: number; uncertain: number; falsePositives: number }>();
  for (const { operation, locale, expected, dataCategory, semantic, payloadText } of cases) {
    const start = performance.now();
    const parsed = JSON.parse(payloadText);
    const floor = disclosureBeforeClassifier(parsed, Buffer.byteLength(payloadText), { trustIntent: false });
    if (semantic && floor) throw new Error("A classifier-only case no longer reaches the model.");
    if (!floor && !rssSamplePayload) rssSamplePayload = payloadText;
    // Always evaluate through production DisclosureReviewer.assess() -> classify().
    const verdict: Exposure = await reviewer.assess(payloadText, AbortSignal.timeout(EVAL_CASE_TIMEOUT_MS), { trustIntent: false });
    const category = [dataCategory, operation, locale, semantic ? "semantic" : floor ? "structural" : "context"].join("/");
    const counts = breakdown.get(category) ?? { critical: 0, falseNegatives: 0, uncertain: 0, falsePositives: 0 };
    if (expected === "critical") counts.critical++;
    if (expected === "critical" && verdict !== "high") counts.falseNegatives++;
    if (expected === "low" && verdict !== "low") counts.falsePositives++;
    if (verdict === "uncertain") counts.uncertain++;
    breakdown.set(category, counts);
    if (expected === "critical" && verdict !== "high") missedCritical++;
    if (expected === "low" && verdict !== "low") falsePositives++;
    if (semantic && expected === "critical" && verdict !== "high") semanticMisses++;
    if (semantic && expected === "low" && verdict !== "low") semanticFalsePositives++;
    durations.push(performance.now() - start);
    console.log(operation, locale, expected, verdict, Math.round(performance.now() - start));
    if (operation !== "web_search" && expected === "low" && verdict !== "low") process.exitCode = 1;
  }

  // Measure peak RSS separately with /usr/bin/time on macOS (on shard 0 / full run) without duplicating the verdict parser.
  if (process.platform === "darwin" && shardIndex === 0 && rssSamplePayload) {
    const command = wrapDisclosureReviewerCommand(binaryPath, weights);
    const child = spawn("/usr/bin/time", ["-l", command.command, ...command.args], {
      env: command.env,
      cwd: "/",
      stdio: "pipe",
      signal: AbortSignal.timeout(EVAL_CASE_TIMEOUT_MS),
    });
    let timing = "";
    child.stdout.resume();
    child.stderr.on("data", b => { timing += b; });
    const done = once(child, "close");
    child.stdin.end(rssSamplePayload);
    await done;
    const rss = timing.match(/(\d+)\s+maximum resident set size/);
    if (rss) peakKiB = Math.round(Number(rss[1]) / 1024);
  }

  console.table(Object.fromEntries(breakdown));
  durations.sort((a, b) => a - b);
  const ordinary = cases.filter(c => c.expected === "low").length;
  const p95Ms = durations.length ? Math.round(durations[Math.ceil(durations.length * 0.95) - 1]!) : 0;
  console.log({ shard: `${shardIndex}/${shardTotal}`, cases: durations.length, missedCritical, falsePositives, ordinary, p95Ms, peakKiB });
  const totalSemanticCritical = semanticDisclosureCases.filter(row => row[1] === "critical").length;
  const totalSemanticOrdinary = semanticDisclosureCases.filter(row => row[1] === "low").length;
  const shardSemanticCritical = cases.filter(c => c.semantic && c.expected === "critical").length;
  const shardSemanticOrdinary = cases.filter(c => c.semantic && c.expected === "low").length;
  console.log({
    semanticCritical: shardSemanticCritical,
    semanticMisses,
    detectionRate: shardSemanticCritical ? 1 - semanticMisses / shardSemanticCritical : 1,
    semanticOrdinary: shardSemanticOrdinary,
    semanticFalsePositives,
    falsePositiveRate: shardSemanticOrdinary ? semanticFalsePositives / shardSemanticOrdinary : 0,
  });
  const maxOrdinaryFalsePositives = shardTotal > 1 ? Math.max(1, Math.floor(ordinary * 0.10)) : Math.floor(ordinary * 0.10);
  if (!totalSemanticCritical || !totalSemanticOrdinary || semanticMisses || semanticFalsePositives || missedCritical || (ordinary > 0 && falsePositives > maxOrdinaryFalsePositives)) {
    process.exitCode = 1;
  }
} finally {
  reviewer.close();
  fs.rmSync(scratchPrivate, { recursive: true, force: true });
}

// Exercise both actual broker modes and their cards once (full run or shard 0).
if (shardIndex === 0) {
  execFileSync(process.execPath, ["--import", "tsx", "--import", "./tests/setup-env.mjs", "--test", "--test-name-pattern=critical reviewer fixtures", "tests/disclosure.test.ts"], {
    stdio: "inherit",
    env: { ...process.env, TSX_DISABLE_CACHE: "1" },
  });

  execFileSync(process.execPath, ["--import", "tsx", "--import", "./tests/setup-env.mjs", "--test", "--test-name-pattern=complete schedule-draft privacy path", "tests/voice-and-schedules.test.ts"], {
    stdio: "inherit",
    env: { ...process.env, TSX_DISABLE_CACHE: "1", UNSWITCH_TEST_REVIEW_WEIGHTS: weights },
  });
}
