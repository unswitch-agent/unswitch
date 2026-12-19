import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CURATED_MUTATIONS } from "./check-policy-mutations.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const INFRA_EXPORTS = new Set(["policy_abi_version", "alloc", "dealloc", "last_result_len"]);
const PROD_ROOTS = ["server", "shared", "plugins", "src"];

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (/\.(?:ts|tsx|mts|mjs)$/.test(entry.name)) {
      out.push(path.relative(ROOT, full).replaceAll("\\", "/"));
    }
  }
  return out;
}

function extractWasmExports(wasmAbiSource) {
  const found = [];
  const re = /#\[no_mangle\]\s*pub\s+extern\s+"C"\s+fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
  let m;
  while ((m = re.exec(wasmAbiSource)) !== null) {
    if (!INFRA_EXPORTS.has(m[1])) found.push(m[1]);
  }
  return found;
}

function extractJsWasmExports(loaderSource) {
  const found = [];
  const re = /export\s+function\s+(wasm[A-Z][A-Za-z0-9_]*)\s*\([^)]*\)\s*\{([\s\S]*?)\n\}/g;
  let m;
  while ((m = re.exec(loaderSource)) !== null) {
    found.push({ name: m[1], body: m[2] });
  }
  return found;
}

function extractKaniHarnesses(proofSource) {
  const found = [];
  const re = /#\[kani::proof\]\s*fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
  let m;
  while ((m = re.exec(proofSource)) !== null) {
    found.push(m[1]);
  }
  return found;
}

export function parseKaniOutput(text) {
  const normalized = text.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  const results = new Map();
  let current = null;
  for (const line of normalized.split("\n")) {
    const startMatch = line.match(/^Checking harness (?:\w+::)*([A-Za-z_][A-Za-z0-9_]*)\.\.\.$/);
    if (startMatch) {
      if (current !== null) {
        throw new Error(`Truncated Kani output before harness ${startMatch[1]} (missing VERIFICATION status for ${current}).`);
      }
      current = startMatch[1];
      continue;
    }
    const statusMatch = line.match(/^VERIFICATION:-\s*(SUCCESSFUL|FAILED)\b/);
    if (statusMatch) {
      if (current === null) {
        throw new Error(`Unexpected Kani VERIFICATION line without preceding Checking harness: ${line}`);
      }
      results.set(current, statusMatch[1]);
      current = null;
    }
  }
  if (current !== null) {
    throw new Error(`Truncated Kani output: missing VERIFICATION status for harness ${current}.`);
  }
  const summaryMatch = normalized.match(/^Complete - (\d+) successfully verified harnesses, (\d+) failures, (\d+) total\.$/m);
  if (!summaryMatch) {
    throw new Error("Missing Kani summary line ('Complete - ... successfully verified harnesses, ... failures, ... total.').");
  }
  const succeeded = Number(summaryMatch[1]);
  const failed = Number(summaryMatch[2]);
  const total = Number(summaryMatch[3]);
  if (failed !== 0 || succeeded !== total || total !== results.size) {
    throw new Error(`Kani verification summary mismatch (succeeded=${succeeded}, failed=${failed}, total=${total}, parsed=${results.size}).`);
  }
  const failingHarnesses = [...results.entries()].filter(([, status]) => status !== "SUCCESSFUL").map(([name]) => name);
  if (failingHarnesses.length > 0) {
    throw new Error(`Kani harnesses failed: ${failingHarnesses.join(", ")}`);
  }
  return { harnesses: [...results.keys()].sort(), succeeded, failed, total };
}

export function verifyPolicyEvidence({ kaniOutputPath } = {}) {
  const registry = JSON.parse(read("formal/invariants.json"));
  assert.equal(registry.version, 2, "Expected formal/invariants.json version 2.");
  const { models, exports: registeredExports } = registry;
  assert.ok(Array.isArray(models) && models.length > 0, "Expected non-empty models list.");
  assert.ok(Array.isArray(registeredExports) && registeredExports.length > 0, "Expected non-empty exports list.");

  // 1. Validate Quint models <-> formal/quint/*.qnt
  const quintFiles = fs.readdirSync(path.join(ROOT, "formal/quint")).filter(name => name.endsWith(".qnt"));
  assert.deepEqual(models.map(spec => spec.file).sort(), quintFiles.sort(), "models mismatch with formal/quint/*.qnt");
  const proofSource = read("rust/policy-kernel/src/kani_proofs.rs");
  const allHarnesses = extractKaniHarnesses(proofSource);
  const allHarnessSet = new Set(allHarnesses);

  for (const { file, invariants, required, runtime, kani = [] } of models) {
    const model = read("formal/quint/" + file);
    const name = file.slice(0, -4);
    assert.ok(read(runtime).includes('("' + name + '")'), "Missing replay for " + file);
    assert.ok(invariants.length && required.length, "No evidence for " + file);
    for (const id of invariants) assert.ok(model.includes("val " + id + " ="), id);
    for (const proof of kani) assert.ok(allHarnessSet.has(proof), "Missing model Kani harness " + proof);
    for (const test of required) {
      assert.ok(model.includes("run " + test + " ="), test);
      const trace = JSON.parse(read("formal/quint/traces/" + name + "_" + test + ".itf.json"));
      assert.equal(trace["#meta"].source, "formal/quint/" + file);
      assert.ok(trace.states.length > 1, test);
    }
  }

  // 2. Two-way map: WASM ABI exports <-> JS exports <-> registry
  const wasmExports = extractWasmExports(read("rust/policy-kernel/src/wasm_abi.rs"));
  assert.deepEqual(
    registeredExports.map(e => e.wasmExport).sort(),
    [...wasmExports].sort(),
    "formal/invariants.json exports do not match #[no_mangle] exports in wasm_abi.rs",
  );

  const jsExports = extractJsWasmExports(read("server/security/policy-kernel.mjs"));
  const jsExportMap = new Map(jsExports.map(e => [e.name, e.body]));
  assert.deepEqual(
    registeredExports.map(e => e.jsExport).sort(),
    [...jsExportMap.keys()].sort(),
    "formal/invariants.json jsExport names do not match server/security/policy-kernel.mjs",
  );

  // 3. Scan production call sites referencing any wasm[A-Z]* identifier.
  const actualCallSites = new Map();
  for (const rootDir of PROD_ROOTS) {
    for (const rel of walkFiles(path.join(ROOT, rootDir))) {
      if (rel.startsWith("server/security/policy-kernel.")) continue;
      const src = read(rel);
      const refs = src.match(/\bwasm[A-Z][A-Za-z0-9_]*/g);
      if (!refs) continue;
      for (const ref of new Set(refs)) {
        if (!actualCallSites.has(ref)) actualCallSites.set(ref, new Set());
        actualCallSites.get(ref).add(rel);
      }
    }
  }

  const securityMd = read("SECURITY.md");
  const decisionTables = JSON.parse(read("formal/decision-tables.json"));
  const registeredTables = new Set();
  const registeredHarnesses = new Set();
  const registeredMutations = new Set();
  const curatedMutationTests = new Set(CURATED_MUTATIONS.map(([testName]) => testName));

  for (const spec of registeredExports) {
    assert.ok(jsExportMap.get(spec.jsExport)?.includes(spec.wasmExport),
      `${spec.jsExport} does not invoke ${spec.wasmExport} in policy-kernel.mjs`);
    assert.ok(fs.existsSync(path.join(ROOT, "rust/policy-kernel/src", spec.rustModule + ".rs")),
      `Missing Rust module ${spec.rustModule}.rs for ${spec.wasmExport}`);

    // Call sites (two-way exact match).
    assert.ok(Array.isArray(spec.callSites) && spec.callSites.length > 0, `Missing callSites for ${spec.wasmExport}`);
    const expectedSites = [...new Set(spec.callSites)].sort();
    const foundSites = [...(actualCallSites.get(spec.jsExport) ?? [])].sort();
    assert.deepEqual(foundSites, expectedSites, `Call-site mismatch for ${spec.jsExport}`);

    // Kani harnesses (non-empty per export).
    assert.ok(Array.isArray(spec.kani) && spec.kani.length > 0, `Missing Kani harnesses for ${spec.wasmExport}`);
    for (const proof of spec.kani) {
      assert.ok(allHarnessSet.has(proof), `Unknown Kani harness ${proof} for ${spec.wasmExport}`);
      registeredHarnesses.add(proof);
    }

    // Differential tests exist and reference jsExport or a wrapper exported from a callSite.
    assert.ok(Array.isArray(spec.differentialTests) && spec.differentialTests.length > 0,
      `Missing differentialTests for ${spec.wasmExport}`);
    const wrapperNames = new Set([spec.jsExport]);
    for (const site of spec.callSites) {
      const siteSrc = read(site);
      for (const m of siteSrc.matchAll(/export\s+(?:async\s+)?function\s+([A-Za-z_][A-Za-z0-9_]*)/g)) {
        wrapperNames.add(m[1]);
      }
    }
    for (const testFile of spec.differentialTests) {
      const testSrc = read(testFile);
      assert.ok([...wrapperNames].some(name => testSrc.includes(name)),
        `Differential test ${testFile} does not reference ${spec.jsExport} or its wrappers`);
    }

    // Curated mutations (non-empty per export).
    assert.ok(Array.isArray(spec.mutations) && spec.mutations.length > 0, `Missing mutations for ${spec.wasmExport}`);
    for (const mut of spec.mutations) {
      assert.ok(curatedMutationTests.has(mut), `Unknown curated mutation test ${mut} for ${spec.wasmExport}`);
      registeredMutations.add(mut);
    }

    // Decision table links (may be empty, verified two-way below).
    assert.ok(Array.isArray(spec.decisionTables), `Missing decisionTables for ${spec.wasmExport}`);
    for (const table of spec.decisionTables) {
      assert.ok(Object.hasOwn(decisionTables.cores, table), `Unknown decision table ${table} for ${spec.wasmExport}`);
      registeredTables.add(table);
    }

    // Verbatim SECURITY.md claims.
    assert.ok(Array.isArray(spec.securityClaims) && spec.securityClaims.length > 0,
      `Missing securityClaims for ${spec.wasmExport}`);
    for (const claim of spec.securityClaims) {
      assert.ok(claim.length >= 16 && securityMd.includes(claim),
        `SECURITY.md missing claim for ${spec.wasmExport}: ${claim}`);
    }
  }

  // Exact two-way closure over all Kani harnesses, curated mutations, decision tables, and call-site wasm* refs.
  assert.deepEqual([...registeredHarnesses].sort(), [...allHarnessSet].sort(),
    "Every #[kani::proof] harness must be registered on an export in formal/invariants.json");
  assert.deepEqual([...registeredMutations].sort(), [...curatedMutationTests].sort(),
    "Every curated mutation test must be registered on an export in formal/invariants.json");
  assert.deepEqual([...registeredTables].sort(), Object.keys(decisionTables.cores).sort(),
    "Every decision table in formal/decision-tables.json must be linked to an export in formal/invariants.json");
  assert.deepEqual([...actualCallSites.keys()].sort(), registeredExports.map(e => e.jsExport).sort(),
    "Production code references an unregistered wasm* export");

  let kaniVerified = null;
  if (kaniOutputPath) {
    const parsed = parseKaniOutput(fs.readFileSync(kaniOutputPath, "utf8"));
    assert.deepEqual(parsed.harnesses, [...allHarnessSet].sort(),
      "Kani output harness set does not match registered harnesses in formal/invariants.json");
    kaniVerified = parsed;
  }

  return {
    modelCount: models.length,
    exportCount: registeredExports.length,
    harnessCount: allHarnesses.length,
    mutationCount: CURATED_MUTATIONS.length,
    kaniVerified,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const kaniIdx = args.indexOf("--kani-output");
  const kaniOutputPath = kaniIdx !== -1 ? args[kaniIdx + 1] : process.env.UNSWITCH_KANI_OUTPUT;
  const summary = verifyPolicyEvidence({ kaniOutputPath });
  console.log(
    `Policy evidence verified: ${summary.modelCount} Quint models, ${summary.exportCount} WASM exports, ` +
    `${summary.harnessCount} Kani harnesses, ${summary.mutationCount} curated mutations` +
    (summary.kaniVerified ? ` (Kani output parsed: ${summary.kaniVerified.succeeded}/${summary.kaniVerified.total} passed).` : "."),
  );

  if (process.env.GITHUB_STEP_SUMMARY) {
    const registry = JSON.parse(read("formal/invariants.json"));
    const rows = registry.models.map(({ file, invariants, required }) =>
      "| " + file + " | " + invariants.length + " | " + required.join(", ") + " |");
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, [
      "### Registered policy evidence", "",
      "| Model | Invariants | Required replay scenarios |", "|---|---:|---|", ...rows, "",
      `WASM exports mapped two-way: ${summary.exportCount}.`,
      `Registered Rust proof harnesses: ${summary.harnessCount}.`,
      `Curated Rust mutations: ${summary.mutationCount}.`,
      summary.kaniVerified ? `Kani output verified: ${summary.kaniVerified.succeeded}/${summary.kaniVerified.total} passed.` : "Execution results appear in the verification and platform test jobs.",
      "",
    ].join("\n"));
  }
}
