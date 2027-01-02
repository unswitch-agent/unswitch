// Replay named scenarios against disposable copies of the real TypeScript runtime.
// Only a failed assertion in the designated test counts as detection.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";

const session = "server/engine/session.ts";
const spendsCall = "const reviewed = this.callBindings.get(callId);\n    this.callBindings.delete(callId);";
const accountMatrix = "all registered account connectors use the same signed Settings, card, reuse and revoke contract";
const pluginMatrix = "every plugin has an explicit permission owner and each saved choice is scoped and revocable";
const matrices = {
  web: "tests/broker-transactions.test.ts",
  trust: "tests/trust-lifecycle.test.ts",
  telegram: "tests/telegram-plugin.test.ts",
  lookup: "tests/lookup-consent-matrix.test.ts",
  connector: "tests/broker-read-consent.test.ts",
  plugin: "tests/connector-plugin-uniformity.test.ts",
  change: "tests/account-change-grants.test.ts",
  widen: "tests/widened-permission.test.ts",
  schedule: "tests/scheduled-permission-law.test.ts",
  model: "tests/saved-model-law.test.ts",
  azure: "tests/azure-models.test.ts",
  servers: "tests/own-servers.test.ts",
  today: "tests/today-permissions.test.ts",
  documents: "tests/long-documents.test.ts",
  context: "tests/context-compaction-and-caching.test.ts",
  coverage: "tests/connector-permission-coverage.test.ts",
  stop: "tests/scheduled-stop-law.test.ts",
  page: "tests/page-changes.test.ts",
  live: "tests/live-desktop-owner.test.ts",
};
const everyStart = "a permission that covers a task covers it on every engine and however it was started";
const oneModel = "one saved choice per model covers every purpose and kind of content, and no other model";
const scheduleLaw = "chat and scheduled reads follow one rule for every connector, in the runtime and in the vault";
const scheduledRun = "scheduled runs: a covered read runs silently and a change stops with a reason, never a waiting card";
const interactiveOnly = "a saved read covers schedules for the enrolled account, unless its card said interactive use only";
const modelTrust = "complete signed chat trust covers tool turns across chats and vault restart";
const settingsCover = kind => "choices saved in Settings cover every request to a provider signed in with " + kind;
const deniedModel = "a denied model request in Today says so and can be tried again from its card";
const sharedText = "a shared-folder text file is read to its last line, with or without line breaks";
const fasterModel = "background work runs only on the chat's model, the user's pick or the one model Settings recommends";
const cardCovers = "Always allow on one model card covers every request to that model, signed in with key";
const oneClick = "lets one click through once, to its own account, before its minute is over";
const onComputer = "only the computer approves a detected desktop action, and a phone may decline it";
const liveAnswer = "an answer to a question of Live needs the same browser, the same tab and this computer, each on its own";
const liveQuestion = "the broker's question for a delegated task reaches only the tab that started Live, pauses it and ends with it";
const audience = "server/broker/review-audience.ts";
// The scenario, its file, the code and the fault. Names after that say which check inside the scenario must fail, and that no other may.
const mutations = [
  ["change", "scheduled runs and requests outside a chat never use a chat permission", "server/broker/grants.ts",
    "!request.chatId || request.unattended)) return false;", "false)) return false;"],
  ["change", "an automatic run makes only the changes saved for scheduled tasks", "server/broker/change-grants.ts",
    "(!schedules || row.schedules === true)", "true"],
  // Each of these once made a task ask again for what the person had already allowed.
  ["change", "a routine edit is allowed for chats and scheduled tasks at once, wherever it is saved", "server/broker/change-grants.ts",
    "isRoutineEdit(row.change) ? { ...row, schedules: true } : row", "row"],
  ["stop", everyStart, "server/engine/claude-code/mcp-server.ts", "run.asTask = bindScheduledDispatch();", ""],
  ["stop", everyStart, "server/engine/run.ts", "asTask ? asTask.run(again) : again()", "again()"],
  ["stop", everyStart, "server/engine/run.ts", "if (!isFollowUp(list)) asTask = ", "asTask = "],
  ["change", "a signed Always allow covers later changes in any chat, and nothing it did not name", "server/broker/change-grants.ts",
    "n.changes.every(change => this.covering(n, change, schedules))", "n.changes.some(change => this.covering(n, change, schedules))"],
  ["change", "a decision without a click, approval or exact changes saves nothing", "server/broker/change-grants.ts",
    'body.via !== "click" || !isAccountChanges', "!isAccountChanges"],
  ["change", "read only withdraws the broker's copy", "server/broker/change-grants.ts",
    'if (body.access !== "ask" && body.access !== "write") return everything();', 'if (body.access !== "ask" && body.access !== "write") return;'],
  ["widen", "Garmin reads: revoke then widen while a call waits stops it", "server/security/permission-revision.ts",
    "[...waiting].filter(call => call.unchanged())", "[...waiting]"],
  ["lookup", "exhaustive trust graph for imap-mail", session,
    'return Boolean(conn && conn.disclosurePolicy === "trust");',
    'return Boolean(conn && conn.app !== "imap-mail" && conn.disclosurePolicy === "trust");'],
  ["connector", "both OpenBudget broker choices update only the matching Settings scope and survive the next chat",
    "server/connectors/permission-receipt.ts", 'allow ? "allow" : "each", receipt.policyKey', '"each", receipt.policyKey'],
  // Saving only what the first request contained is how the same model came to ask again and again.
  ["trust", oneModel, "server/broker/grants.ts", "intent, remember: { scope: whole } }", "intent }"],
  ["trust", oneModel, "server/broker/known-scopes.ts",
    'const wholeModel = ({ provider, model }: Scope): Scope => ({ provider, model,', 'const wholeModel = ({ provider }: Scope): Scope => ({ provider,'],
  ["coverage", scheduledRun, session, "runConnections(this.state, this)", "this.state.connections"],
  ["schedule", scheduleLaw, "server/schedules/connectors.ts",
    'readPolicy: "each", accountReadGrants: []', 'readPolicy: "allow", accountReadGrants: []'],
  ["schedule", scheduleLaw, "server/schedules/connectors.ts", 'access: conn.access === "read" ? "read" : "ask"', "access: conn.access"],
  // Either of these alone still stops an edit allowed for one account.
  ["schedule", scheduleLaw, "server/schedules/connectors.ts", "reviewActions: [], standing: conn.standing.filter(grant => grant.sensitive)", ""],
  ["schedule", scheduleLaw, "server/connectors/plugin-consent.ts",
    'const choice = scheduled ? scheduledReadChoice(user(uid), id) : "inherit";', 'const choice: string = "inherit";'],
  ["schedule", scheduleLaw, "server/broker/grants.ts",
    ": task ? [task, SCHEDULES, EVERYWHERE] : [null, EVERYWHERE];", ": task ? [task, EVERYWHERE] : [null, EVERYWHERE];"],
  ["schedule", scheduleLaw, "server/broker/grants.ts",
    ": task ? [task, SCHEDULES, EVERYWHERE] : [null, EVERYWHERE];", ": [task ?? null, SCHEDULES, EVERYWHERE];"],
  ["schedule", scheduleLaw, "server/schedules/connectors.ts",
    ', ...(scheduledReadChoice(state, id) === "allow" ? { scheduledReads: readsWithout(state, id) } : {})', ""],
  ["schedule", scheduleLaw, "server/connectors/unconfirmed-reads.ts", "if (missing(chat, inChats)) chats.push(id);", ""],
  ["web", interactiveOnly, "server/broker/grants.ts",
    ": task ? [task, SCHEDULES, EVERYWHERE] : [null, EVERYWHERE];", ": [task ?? null, null, SCHEDULES, EVERYWHERE];"],
  ["trust", modelTrust, "server/broker/model-consent.ts",
    "needed.every(choice => row.choices.includes(choice))", 'row.choices.includes("sensitive")'],
  ["trust", "one signed image approval sends one image, and Always allow covers only images until it is revoked",
    "server/broker/model-consent.ts", 'this.covers(provider, ["images"])', "this.covers(provider, [])"],
  ["trust", modelTrust, "server/broker/model-consent.ts",
    "r.provider === provider && r.enrollment === enrollment", "r.provider === provider"],
  // Each of these once made an Always allow ask again, or would let it cover too much.
  ["trust", modelTrust, "server/broker/grants.ts",
    "if (request && standing) {", 'if (request && standing && scope.purpose === "Conversation" && !request.task) {'],
  ["model", settingsCover("key"), "server/broker/grants.ts",
    "if (request && standing) {", "if (request && standing && request.purpose === undefined) {"],
  ["model", settingsCover("key"), "server/broker/grants.ts",
    "(request.task || !request.unattended) && !this.vault.locked", "!this.vault.locked"],
  ["model", settingsCover("oauth"), "server/store/credentials.ts",
    "if (!renewed || !prevGen) (this.payload", "(this.payload"],
  ["model", settingsCover("oauth"), "server/store/credentials.ts",
    "const renewed = sameSignIn && this.enrolling.getStore()?.id !== providerId;", "const renewed = sameSignIn;"],
  ["servers", "keeps permissions for the same address and key, and starts over for any other", "server/broker/own-servers.ts",
    "fresh: same?.key !== key", "fresh: !saved"],
  ["servers", "never sends a key or a message to an address the paired browser did not sign", "server/broker/own-servers.ts",
    "const same = saved?.server.address === address ? saved : undefined;", "const same = saved;"],
  ["azure", "connects one resource and reaches GPT, Claude and DeepSeek through their own deployments", "server/store/credentials.ts",
    "Boolean(prev.env && next.env) && prev.key === next.key", "false"],
  ["model", settingsCover("external"), "server/broker/model-consent.ts",
    '?? (provider === "claude-code" && !vault.locked ? "claude-code" : null)', "?? null"],
  ["model", cardCovers, "server/broker/grants.ts",
    "alternatives: [...supersets, whole]", "alternatives: supersets"],
  ["model", fasterModel, "server/engine/background-model.ts",
    'if (provider === "openrouter" && !openRouterHeliumConfirmed()) return undefined;', ""],
  ["model", fasterModel, "server/engine/background-model.ts",
    "backgroundModel?.provider === active.provider", "backgroundModel"],
  ["documents", "a page longer than one read continues exactly where it stopped", "server/documents/pdf-extract.mjs",
    "if (part.next !== undefined) nextAt =", "if (false) nextAt ="],
  ["documents", sharedText, "server/engine/session.ts",
    "...(result.paged ? { paged: true } : {}),", ""],
  ["documents", sharedText, "server/files/worker.mjs",
    "const buffer = readExact(fd, limit, start);", "const buffer = readExact(fd, limit, start + (start ? 90 : 0));"],
  ["documents", "a very long archived output can be read in order and searched to its last line", "server/engine/context-archive.ts",
    "while (pos < text.length) {", "while (pos < text.length && chunks.length < 400) {"],
  ["context", "a file read that already fits reaches a large model whole", "server/engine/pi-runner.ts",
    "result.paged ? session.maxReadChars + PAGED_ENVELOPE_CHARS : archiveThreshold", "archiveThreshold"],
  ["context", "archives oversized (>8KB) tool outputs on ingest inside runPiTurn while preserving result provenance", "server/engine/pi-runner.ts",
    'if (archivedOutput) session.toolCatalog?.reveal("search_tool_output");', "if (archivedOutput) {}"],
  ["today", deniedModel, "server/models/stream-errors.ts",
    "const refusal = status ? undefined : localRefusal(raw);", "const refusal = undefined;"],
  ["today", deniedModel, "server/routes/chats.ts",
    ' || item.status === "error"', ""],
  ["today", "the button on a stopped Today run starts the review that asks", "server/routes/chats.ts",
    'item.status === "needs-approval" || item.status === "error"', "false"],
  ["trust", "signed provider verification sends exactly one fixed probe without asking for general completion access",
    "server/broker/rpc/llm.ts", "if (!apiKeyOverride && !probe) await this.deps.transactions.model",
    "if (!apiKeyOverride) await this.deps.transactions.model"],
  ["connector", "covered Composio reads never ask again when reordered, duplicated or combined with verified search",
    "server/broker/transaction.ts", "const read = this.grants.reads.composio(call);",
    "const read = calls.length > 1 ? undefined : this.grants.reads.composio(call);"],
  ["telegram", "Telegram trust follows the enrolled collection while pending reads stay bound to the exact posts",
    "server/core/plugins.ts", 'stable ? ["collection", stable[1]] : target', "target"],
  ["lookup", "zoom keeps destination trust available after read permission",
    "server/store/db.ts", 'const disclosurePolicy = saved.disclosurePolicy === "trust"', 'const disclosurePolicy = app.app !== "zoom" && saved.disclosurePolicy === "trust"'],
  ["web", "a signed page, domain, query, search or trust choice never asks for a second confirmation",
    "server/broker/rpc/signed-actions.ts",
    "if (observed?.scope || observed?.trustDisclosure) checkWebDecision();",
    'if (observed?.scope || observed?.trustDisclosure) return this.deps.transactions.confirm("Save a standing web permission", observed.scope, AbortSignal.timeout(2000), false);'],
  // Drop precisely one provider's choice. Representative happy paths for a
  // different provider would pass, so require the exhaustive matrix to fail.
  ...["imap-mail", "zoom"].map(app => ["connector", accountMatrix, "server/broker/grants.ts",
    "if (!read) return;\n    const { duration, scheduled } = body.readAccess;",
    'if (!read || read.target.app === "' + app + '") return;\n    const { duration, scheduled } = body.readAccess;']),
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
    spendsCall, spendsCall.split("\n")[0]],
  ["lifecycle", "concurrent consumers cannot both deliver the reviewed action", session,
    spendsCall, spendsCall.split("\n")[0]],
  // A click's minute is checked when a request matches it and again before sending. Each check hides a fault in the other
  // from anything that only counts what was sent, or only counts cards.
  ["page", oneClick, "server/broker/page-changes.ts",
    "item.expires > now && item.live()", "item.expires >= now && item.live()", "a request at 60,000 ms", "approval cards"],
  ["page", oneClick, "server/broker/grants.ts",
    "revision !== this.host.revision || Date.now() >= expires", "revision !== this.host.revision || Date.now() > expires",
    "matched at 59,999 ms and sent at 60,000 ms", "provider calls"],
  // Who sees the broker's own questions, and whose answer counts.
  ["live", onComputer, audience, 'return !permission.computer || action === "deny" || by.local === true;', "return true;"],
  ["live", liveAnswer, audience, "by.local === true && by.browserId", "by.browserId"],
  ["live", liveAnswer, audience, "by.browserId === live.browserId && ", ""],
  ["live", liveAnswer, audience, " && owner === live.owner", ""],
  ["live", liveQuestion, audience, "return live ? {", "return live && !id ? {"],
  ["live", liveQuestion, audience, "ui.holdLive?.(live !== undefined);", ""],
];
const registryFile = "formal/invariants.json";
const registry = JSON.parse(readFileSync(new URL("../" + registryFile, import.meta.url), "utf8")).models;

/** The code that gets a planted fault, and the tests and registry that must notice it. CI runs this check when one changes. */
export const APPROVAL_INPUTS = [...new Set([
  "scripts/check-authorization-mutations.mjs", registryFile, "tests/setup-env.mjs", "tests/helpers/quint-itf.ts", "tests/helpers/quint-replay-drivers.ts",
  ...Object.values(matrices), ...registry.map(row => row.runtime).filter(Boolean), ...mutations.map(([, , file]) => file),
])];

/** Whether one check failed and nothing else did, apart from the tests it is part of. TAP lists the inner ones first. */
function failsOnly(lines, path) {
  const failed = lines.flatMap(line => /^ *not ok \d+ - (.*)$/.exec(line)?.[1] ?? []);
  return isDeepStrictEqual(failed, path.toReversed());
}

const execute = promisify(execFile);
async function run(cwd, name, label, mutated, designated = []) {
  const model = name === "lifecycle" ? "authorization_lifecycle" : name + "_authorization";
  const spec = registry.find(row => row.file === model + ".qnt");
  const runtime = matrices[name] ?? spec.runtime;
  const index = matrices[name] ? -1 : spec.required.indexOf(label + "Test");
  const prefix = { account: "account authorization", disclosure: "disclosure authorization",
    scheduled: "manual schedule", lifecycle: "provider lifecycle" }[name];
  const title = index < 0 ? label : prefix + " replay " + (index + 5);
  const result = await execute(process.execPath, ["--import", "tsx", "--import", "./tests/setup-env.mjs",
    "--test", "--test-reporter=tap", "--test-name-pattern=^" + title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$", runtime],
  { cwd, encoding: "utf8", timeout: 60000, maxBuffer: 1 << 26, env: { ...process.env, TSX_DISABLE_CACHE: "1" } })
    .then(({ stdout, stderr }) => ({ code: 0, stdout, stderr }), error => {
      // A test that never started or ran out of time proves nothing.
      if (typeof error.code !== "number" || error.killed) throw error;
      return error;
    });
  const lines = result.stdout.split("\n");
  const status = mutated ? "not ok" : "ok";
  if (result.code !== Number(mutated) || !lines.some(line => line.startsWith(status + " ") && line.endsWith(" - " + title)) ||
      (mutated && !result.stdout.includes("ERR_ASSERTION")) || (designated.length && !failsOnly(lines, [title, ...designated]))) {
    throw new Error("Unexpected result for " + title + (mutated ? " with a planted fault" : "") + "\n" + result.stdout + result.stderr);
  }
}

// Each worker plants its faults in its own copy, one at a time.
async function worker({ files, queue, clean, failures }) {
  const cwd = mkdtempSync(join(tmpdir(), "authorization-"));
  try {
    for (const file of files) {
      const dest = join(cwd, file);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(file, dest);
    }
    symlinkSync(resolve("node_modules"), join(cwd, "node_modules"), "junction");
    const fileFilter = "server/files/build/file-filter.node";
    if (existsSync(fileFilter)) {
      mkdirSync(dirname(join(cwd, fileFilter)), { recursive: true });
      copyFileSync(fileFilter, join(cwd, fileFilter));
    }
    for (let next = queue.shift(); next; next = queue.shift()) {
      const [name, label, file, from, to, ...designated] = next;
      const path = join(cwd, file);
      const original = readFileSync(path, "utf8");
      try {
        assert.equal(original.split(from).length, 2, "Mutation must match exactly once " + from);
        // Every fault is undone before the next one, so one clean run per scenario is enough.
        const key = name + "\0" + label;
        if (!clean.has(key)) clean.set(key, run(cwd, name, label, false));
        await clean.get(key);
        writeFileSync(path, original.replace(from, to));
        await run(cwd, name, label, true, designated);
        console.log("Detected", name, label);
      } catch (error) {
        failures.push(label);
        console.error("NOT DETECTED", name, label, "\n  " + from + "\n", error);
      } finally {
        writeFileSync(path, original);
      }
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "-z", "--",
    "server", "shared", "plugins", "formal", "tests", "src", "packaging/guest", "package.json", "tsconfig.json"], { encoding: "utf8" }).split("\0").filter(Boolean);
  const failures = [], shared = { files, queue: [...mutations], clean: new Map(), failures };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(3, Math.floor(availableParallelism() / 2))) }, () => worker(shared)));
  if (failures.length) process.exitCode = 1;
  else console.log("All " + mutations.length + " planted faults were detected.");
}
