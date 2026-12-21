// Replay named scenarios against disposable copies of the real TypeScript runtime.
// Only a failed assertion in the designated test counts as detection.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const session = "server/engine/session.ts";
const accountMatrix = "all registered account connectors use the same signed Settings, card, reuse and revoke contract";
const pluginMatrix = "every plugin has an explicit permission owner and each saved choice is scoped and revocable";
const matrices = {
  web: "tests/broker-transactions.test.ts",
  connector: "tests/broker-read-consent.test.ts",
  plugin: "tests/connector-plugin-uniformity.test.ts",
};
const mutations = [
  ["web", "a signed page, domain, query, search or trust choice never asks for a second confirmation",
    "server/broker/rpc/signed-actions.ts",
    "if (observed?.scope || observed?.trustDisclosure) checkWebDecision();",
    'if (observed?.scope || observed?.trustDisclosure) return this.deps.transactions.confirm("Save a standing web permission", observed.scope, AbortSignal.timeout(2000), false);'],
  // Drop precisely one provider's choice. Representative happy paths for a
  // different provider would pass, so require the exhaustive matrix to fail.
  ...["imap-mail", "zoom"].map(app => ["connector", accountMatrix, "server/broker/grants.ts",
    "if (!read) return;\n    const resolve = this.bindRead", 'if (!read || read.target.app === "' + app + '") return;\n    const resolve = this.bindRead']),
  ["plugin", pluginMatrix, "server/connectors/plugin-consent.ts",
    "const next = { [key]: policy };", 'const next = { [key]: key === "investmentReadPolicy" ? "each" : policy };'],
  ["account", "reconnect", "server/connectors/connection-permissions.ts",
    "if (revision) account.readRevision = revision;", "account.readRevision = undefined;"],
  ["disclosure", "sameSource", session,
    "[this.exposureRevision, this.externalUntrustedRead,", "[this.externalUntrustedRead,"],
  ["scheduled", "cycle", "server/schedules/connectors.ts",
    "records.get(state)?.get(id)?.revision ?? 0", "0"],
  ["scheduled", "edited", "server/schedules/store.ts",
    "stored.prompt !== task.prompt ||", ""],
  ["scheduled", "unattended requests that require a card stop without delivery", session,
    'if (review.outcome === "ask") {', 'if (!this.unattended && review.outcome === "ask") {'],
  ["lifecycle", "sameSource", session,
    "outgoing !== undefined && outgoing !== this.disclosureProvenance()", "false"],
  ["lifecycle", "expire", session, "Date.now() >= expires ||", ""],
  ["lifecycle", "a mismatched payload spends the call and cannot authorize a later retry", session,
    "\n    this.callBindings.delete(callId);", ""],
  ["lifecycle", "concurrent consumers cannot both deliver the reviewed action", session,
    "\n    this.callBindings.delete(callId);", ""],
];
const registry = JSON.parse(readFileSync("formal/invariants.json", "utf8")).models;
const cwd = mkdtempSync(join(tmpdir(), "authorization-"));
function run(name, label, mutated) {
  const model = name === "lifecycle" ? "authorization_lifecycle" : name + "_authorization";
  const spec = registry.find(row => row.file === model + ".qnt");
  const runtime = matrices[name] ?? spec.runtime;
  const index = matrices[name] ? -1 : spec.required.indexOf(label + "Test");
  const prefix = { account: "account authorization", disclosure: "disclosure authorization",
    scheduled: "manual schedule", lifecycle: "provider lifecycle" }[name];
  const title = index < 0 ? label : prefix + " replay " + (index + 5);
  const result = spawnSync(process.execPath, ["--import", "tsx", "--import", "./tests/setup-env.mjs",
    "--test", "--test-reporter=tap", "--test-name-pattern=^" + title + "$", runtime],
  { cwd, encoding: "utf8", timeout: 60000, env: { ...process.env, TSX_DISABLE_CACHE: "1" } });
  if (result.error) throw result.error;
  const lines = result.stdout.split("\n");
  const status = mutated ? "not ok" : "ok";
  if (result.status !== Number(mutated) || !lines.some(line => line.startsWith(status + " ") && line.endsWith(" - " + title)) ||
      (mutated && !result.stdout.includes("ERR_ASSERTION"))) {
    throw new Error("Unexpected result for " + title + "\n" + result.stdout + result.stderr);
  }
}

try {
  const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "-z", "--",
    "server", "shared", "plugins", "formal", "tests", "packaging/guest", "package.json", "tsconfig.json"], { encoding: "utf8" });
  for (const file of files.split("\0").filter(Boolean)) {
    const dest = join(cwd, file);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(file, dest);
  }
  symlinkSync(resolve("node_modules"), join(cwd, "node_modules"), "junction");
  for (const [name, label, file, from, to] of mutations) {
    const path = join(cwd, file);
    const original = readFileSync(path, "utf8");
    assert.equal(original.split(from).length, 2, "Mutation must match exactly once " + from);
    run(name, label, false);
    writeFileSync(path, original.replace(from, to));
    run(name, label, true);
    writeFileSync(path, original);
    console.log("Detected", name, label);
  }
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
