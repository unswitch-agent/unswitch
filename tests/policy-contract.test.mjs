import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { parseKaniOutput, verifyPolicyEvidence } from "../scripts/check-policy-evidence.mjs";
import { syncPolicyBridge } from "../scripts/generate-policy-bridge.mjs";
import {
  isPolicyKernelLoaded, wasmAssembleAuthorization, wasmCurrentAuthorization, wasmEvaluateBuiltinConnector,
  wasmEvaluateOtherApp, wasmEvaluateWebRules, wasmDecideHostWrite,
  wasmIntersectHostPermissions, wasmIsAutoRunOrScript, wasmIsSecretFile,
  wasmPlanPermissionCommit, wasmResolveActionEffect,
  wasmResolveCardConsent, wasmEvaluateBrowserReview, wasmEvaluateDesktopCommit,
} from "../server/security/policy-kernel.mjs";

const digest = "1".repeat(64);
const changed = "2".repeat(64);
const interactiveFacts = {
  action: digest, policy: digest, requires_target: false, target: null, requires_accounts: false, accounts: null,
  requires_disclosure: false, disclosure: null, scheduled: false, unattended: false, schedule_scope: null, task: null, task_revision: null,
};
const scheduledFacts = {
  ...interactiveFacts, requires_target: true, target: digest, requires_accounts: true, accounts: digest,
  requires_disclosure: true, disclosure: digest, scheduled: true, schedule_scope: digest, task: digest, task_revision: digest,
};

test("rejects malformed and mismatched policy-kernel.sha256 before loading WASM", async t => {
  const copyLoader = (digestContent) => {
    const dir = mkdtempSync(join(tmpdir(), "unswitch-wasm-sha-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    for (const file of ["policy-kernel.mjs", "policy-kernel.generated.mjs", "policy-kernel.wasm"]) {
      copyFileSync(join("server/security", file), join(dir, file));
    }
    writeFileSync(join(dir, "policy-kernel.sha256"), digestContent, "utf8");
    return dir;
  };
  const malformedDir = copyLoader("not-a-sha256  policy-kernel.wasm\n");
  const malformedMod = await import(pathToFileURL(join(malformedDir, "policy-kernel.mjs")).href);
  assert.throws(() => malformedMod.isPolicyKernelLoaded(), /Invalid policy kernel SHA-256 digest/);

  const mismatchDir = copyLoader(`${"0".repeat(64)}  policy-kernel.wasm\n`);
  const mismatchMod = await import(pathToFileURL(join(mismatchDir, "policy-kernel.mjs")).href);
  assert.throws(() => mismatchMod.isPolicyKernelLoaded(), /Policy kernel WASM SHA-256 mismatch/);
});

test("generated policy bridge matches Rust ABI and serde types", () => {
  assert.doesNotThrow(() => syncPolicyBridge(true));
});

test("rejects incompatible WASM before caching the instance", t => {
  const stub = t.mock.method(WebAssembly, "Instance", function () {
    return { exports: { policy_abi_version: () => 99 } };
  });
  assert.throws(isPolicyKernelLoaded, /Incompatible policy kernel ABI/);
  stub.mock.restore();
  assert.equal(isPolicyKernelLoaded(), true);
});

test("rejects unknown and inconsistent verdicts at the bridge", t => {
  const validCommit = { keys: [], persist_ok: true };
  const validHostPerms = {
    previous: { desktop: false, folders: [] },
    next: { desktop: false, folders: [] },
    is_win32: false,
    case_insensitive_fs: false,
  };
  for (const [call, payload, result] of [
    [wasmResolveActionEffect, {}, { kind: "future-action", lasting: false }],
    [wasmResolveActionEffect, {}, { kind: "write" }],
    [wasmAssembleAuthorization, interactiveFacts, { mode: "interactive" }],
    [wasmEvaluateOtherApp, {}, { outcome: { "allow-search": { inspect_read: "false" } }, resolved_kind: null, lasting: false }],
    [wasmEvaluateOtherApp, {}, { outcome: "allow-other-chat", resolved_kind: "bogus", lasting: false }],
    [wasmEvaluateOtherApp, {}, { outcome: "allow-other-chat", resolved_kind: null }],
    [wasmEvaluateBuiltinConnector, {}, { outcome: "sensitive-allow", resolved_kind: "send", lasting: false, sensitive_allowed: false, sensitive_missing: [] }],
    [wasmEvaluateBuiltinConnector, {}, { outcome: "allow", resolved_kind: null, sensitive_allowed: false, sensitive_missing: [] }],
    [wasmEvaluateWebRules, {}, { decision: "future" }],
    [wasmEvaluateWebRules, {}, { decision: "deny", reason: "blocked", source: "unknown" }],
    [wasmDecideHostWrite, {}, { outcome: "future" }],
    [wasmPlanPermissionCommit, validCommit, { committed: true, dispositions: ["future"] }],
    [wasmPlanPermissionCommit, validCommit, { committed: true, dispositions: [], extra: true }],
    [wasmIntersectHostPermissions, validHostPerms, { folders: [] }],
    [wasmIntersectHostPermissions, validHostPerms, { desktop: false, folders: [{ path: "/tmp/a", mode: "admin", dev: "1", ino: "2", source: "shared" }] }],
    [wasmIntersectHostPermissions, validHostPerms, { desktop: false, folders: [], extra: true }],
    [wasmResolveCardConsent, {}, "maybe"],
    [wasmEvaluateBrowserReview, {}, { outcome: "allow", grant: "root" }],
    [wasmEvaluateBrowserReview, {}, { outcome: "ask", offer: "open-site", extra: true }],
    [wasmEvaluateDesktopCommit, {}, { outcome: "confirm", action_kind: "send", reason_code: "commit_key", target_source: "bogus" }],
    [wasmEvaluateDesktopCommit, {}, { outcome: "refuse", code: "bogus" }],
  ]) {
    const stub = t.mock.method(TextDecoder.prototype, "decode", () => JSON.stringify(result));
    try {
      assert.throws(() => call(payload), /Invalid policy kernel verdict/);
    } finally {
      stub.mock.restore();
    }
  }
});

test("the kernel assembles a snapshot only from facts that cover every bound dimension", () => {
  assert.equal(wasmAssembleAuthorization(interactiveFacts).mode, "interactive");
  assert.equal(wasmAssembleAuthorization(scheduledFacts).mode, "scheduled-manual");
  assert.equal(wasmAssembleAuthorization({ ...scheduledFacts, unattended: true }).mode, "unattended");
  for (const bad of [
    ...["target", "accounts", "disclosure", "schedule_scope", "task"].map(key => ({ ...scheduledFacts, [key]: null })),
    ...["target", "accounts", "disclosure", "schedule_scope", "task", "task_revision"].map(key => ({ ...interactiveFacts, [key]: digest })),
    ...["action", "policy", "target", "accounts", "disclosure", "schedule_scope", "task", "task_revision"].map(key => ({ ...scheduledFacts, [key]: "raw-account" })),
    { ...interactiveFacts, unattended: true },
    { ...interactiveFacts, extra: true },
    { ...interactiveFacts, action: undefined },
  ]) {
    assert.throws(() => wasmAssembleAuthorization(bad), /no result/, JSON.stringify(bad));
  }
});

test("authorization requires an unexpired snapshot matching every live dimension", () => {
  for (const facts of [interactiveFacts, scheduledFacts, { ...scheduledFacts, unattended: true }]) {
    const approved = wasmAssembleAuthorization(facts);
    assert.equal(wasmCurrentAuthorization(approved, facts, 1, 2), true);
    assert.equal(wasmCurrentAuthorization(approved, facts, 2, 2), false);
    for (const key of Object.keys(facts).filter(key => typeof facts[key] === "string")) {
      assert.equal(wasmCurrentAuthorization(approved, { ...facts, [key]: changed }, 1, 2), false, key);
      assert.equal(wasmCurrentAuthorization(approved, { ...facts, [key]: undefined }, 1, 2), false, key);
    }
  }
  const approved = wasmAssembleAuthorization(scheduledFacts);
  assert.equal(wasmCurrentAuthorization(approved, { ...scheduledFacts, unattended: true }, 1, 2), false);
  // Live facts cannot be replaced by a finished snapshot.
  assert.equal(wasmCurrentAuthorization(approved, approved, 1, 2), false);
});

test("every JSON WASM entrypoint rejects unknown top-level and nested fields by failing closed", () => {
  const baseBuiltin = {
    app: "gmail",
    connector: "composio",
    slug: "GMAIL_FETCH_EMAILS",
    prefix: 1,
    args_mention_guests: false,
    arg_effect: null,
    conn_status: "ready",
    access: "ask",
    trusted_disclosure: false,
    review_actions: ["write"],
    accounts: [{ id: "ca_fixture", composio_id: "ca_fixture", status: "active", connected_at: 1000 }],
    saved_standing: [],
    account_selector: "ca_fixture",
    coverage: "verified",
    policy_hard_deny: false,
    policy_mention_warning: false,
    reviews_search_text: false,
    private_context: "none",
    sensitive_scopes: null,
    has_alternate_account: false,
  };
  assert.equal(wasmEvaluateBuiltinConnector(baseBuiltin).outcome, "allow");
  assert.equal(wasmEvaluateBuiltinConnector({ ...baseBuiltin, extra: true }).outcome, "refuse-read-only");
  assert.equal(wasmEvaluateBuiltinConnector({
    ...baseBuiltin,
    accounts: [{ ...baseBuiltin.accounts[0], extra: true }],
  }).outcome, "refuse-read-only");
  assert.equal(wasmEvaluateBuiltinConnector({
    ...baseBuiltin,
    saved_standing: [{ kind: "write", account_id: "ca_fixture", connected_at: 1000, sensitive_effect: null, sensitive_target: null, extra: true }],
  }).outcome, "refuse-read-only");
  assert.equal(wasmEvaluateBuiltinConnector({
    ...baseBuiltin,
    slug: "GMAIL_SEND_EMAIL",
    sensitive_scopes: [{ effect: "sendMail", target: "alice@example.test", extra: true }],
  }).outcome, "refuse-read-only");

  const baseOther = {
    slug: "COMPOSIO_SEARCH_WEB",
    prefix: 2,
    args_mention_guests: false,
    has_account_selector: false,
    web_hard_deny: false,
    web_mention_warning: false,
    restrictive_access: "none",
    toolkit: { saved: { is_ask: true, seen_positive: true, is_composio_search: true } },
    trusted_disclosure: true,
    unprompted_addr: false,
    cross_source: false,
    carries_private_data: false,
    live_delegation: false,
    has_chat_grant: false,
    reviews_search_text: false,
  };
  assert.deepEqual(wasmEvaluateOtherApp(baseOther).outcome, { "allow-search": { inspect_read: false } });
  assert.equal(wasmEvaluateOtherApp({ ...baseOther, extra: 1 }).outcome, "refuse-web-deny");
  assert.equal(wasmEvaluateOtherApp({
    ...baseOther,
    toolkit: { saved: { is_ask: true, seen_positive: true, is_composio_search: true, extra: 1 } },
  }).outcome, "refuse-web-deny");

  const baseWeb = {
    origin: "https://example.test",
    href: "https://example.test/",
    hostname: "example.test",
    pathname: "/",
    method: "GET",
    rules: [{ target: "https://example.test", scope: "site", access: "read", decision: "allow" }],
    services: [{ app: "gmail", target: "mail.example.test", name: "Gmail" }],
    removed: [],
  };
  assert.equal(wasmEvaluateWebRules(baseWeb).decision, "allow");
  assert.equal(wasmEvaluateWebRules({ ...baseWeb, extra: true }).decision, "deny");
  assert.equal(wasmEvaluateWebRules({ ...baseWeb, rules: [{ ...baseWeb.rules[0], extra: true }] }).decision, "deny");
  assert.equal(wasmEvaluateWebRules({ ...baseWeb, services: [{ ...baseWeb.services[0], extra: true }] }).decision, "deny");

  const baseCommit = { keys: [{ had_initial: true, has_next: true, has_restriction: false }], persist_ok: true };
  assert.equal(wasmPlanPermissionCommit(baseCommit).committed, true);
  assert.throws(() => wasmPlanPermissionCommit({ ...baseCommit, extra: true }), /no result/);
  assert.throws(() => wasmPlanPermissionCommit({ ...baseCommit, keys: [{ ...baseCommit.keys[0], extra: true }] }), /no result/);

  const baseHostWrite = {
    target: "/tmp/shared/note.md",
    relative_name: "note.md",
    is_win32: false,
    grant_mode: "write",
    write_policy: "never",
    allow_untrusted_updates: false,
    operation: "write",
    directory: false,
    empty: false,
    existing_mode: 0,
    notes: false,
    allow_office_binary: false,
    source_path: null,
    external_untrusted_read: false,
    existing_target: false,
    inside_git_storage: false,
    has_content: false,
    note_content_safe: true,
    has_active_or_remote_markup: false,
  };
  assert.equal(wasmDecideHostWrite(baseHostWrite).outcome, "allow");
  assert.equal(wasmDecideHostWrite({ ...baseHostWrite, extra: true }).outcome, "refuse");
  assert.equal(wasmDecideHostWrite({ ...baseHostWrite, operation: "invalid" }).outcome, "refuse");

  const baseHostPerms = {
    previous: { desktop: false, folders: [{ path: "/tmp/a", mode: "write", dev: "1", ino: "2", source: "shared" }] },
    next: { desktop: false, folders: [{ path: "/tmp/a", mode: "write", dev: "1", ino: "2", source: "shared" }] },
    is_win32: false,
    case_insensitive_fs: false,
  };
  assert.equal(wasmIntersectHostPermissions(baseHostPerms).folders.length, 1);
  assert.throws(() => wasmIntersectHostPermissions({ ...baseHostPerms, extra: true }), /no result/);
  assert.throws(() => wasmIntersectHostPermissions({
    ...baseHostPerms,
    previous: { ...baseHostPerms.previous, extra: true },
  }), /no result/);

  assert.equal(wasmIsSecretFile("/tmp/shared/note.md", false, false), false);
  assert.equal(wasmIsAutoRunOrScript("/tmp/shared/note.md", false), false);
  const listFiles = { slug: "listFiles", known_app: null, prefix: 0, args_mention_guests: false, arg_effect: null };
  assert.deepEqual(wasmResolveActionEffect(listFiles), { kind: null, lasting: false });
  for (const bad of [{ ...listFiles, extra: true }, { ...listFiles, slug: " " }, { ...listFiles, arg_effect: { declared: "send" } },
    { ...listFiles, known_app: true, slug: "GMAIL_BATCH_MODIFY_MESSAGES" }]) {
    assert.deepEqual(wasmResolveActionEffect(bad), { kind: "write", lasting: true });
  }

  const baseConsent = {
    proposal: { proposal: "standing" },
    app: "gmail",
    kind: "send",
    card_reason: null,
    tool: "GMAIL_SEND_EMAIL",
    multiple_destinations: false,
    verified_read: false,
    has_reusable_target: true,
    unverified_lookup: false,
    destination_only: null,
    private_origin: false,
  };
  assert.equal(wasmResolveCardConsent(baseConsent), "allow-remember");
  assert.equal(wasmResolveCardConsent({ ...baseConsent, extra: true }), "reject");
  assert.equal(wasmResolveCardConsent({ ...baseConsent, proposal: { proposal: "standing", extra: true } }), "reject");
  assert.equal(wasmResolveCardConsent({
    ...baseConsent,
    proposal: { proposal: "disclosure-trust", target: { kind: "connection", app: "gmail", extra: true } },
  }), "reject");

  const baseBrowser = { op: "press", key_empty: false, key_invalid: false, key_blocked: false, key_risky: false, key_submits: false, session: {
    scheduled: false, has_snapshot: false, snapshot_chat_matches: false, snapshot_is_agent_mode: false,
    snapshot_session_actions: false, origin_in_approved_origins: false, current_url_origin_matches: false,
    current_url_exact_matches_snapshot: false, origin_in_resource_origins: false, site_resources_granted: false,
  } };
  assert.deepEqual(wasmEvaluateBrowserReview(baseBrowser), { outcome: "allow", grant: "plain" });
  assert.deepEqual(wasmEvaluateBrowserReview({ ...baseBrowser, extra: true }), { outcome: "refuse", code: "invalid-input" });
  assert.deepEqual(wasmEvaluateBrowserReview({ ...baseBrowser, session: { ...baseBrowser.session, extra: true } }), { outcome: "refuse", code: "invalid-input" });

  assert.deepEqual(wasmEvaluateDesktopCommit({ kind: "tab-switch-only" }), { outcome: "allow" });
  assert.deepEqual(wasmEvaluateDesktopCommit({ kind: "tab-switch-only", extra: true }), { outcome: "refuse", code: "invalid-input" });
  assert.deepEqual(wasmEvaluateDesktopCommit({ kind: "drag-to-ref", phrase_kind: "none", extra: true }), { outcome: "refuse", code: "invalid-input" });
});

test("contradictory built-in connector inputs fail closed", () => {
  const base = {
    app: "gmail",
    connector: "composio",
    slug: "GMAIL_FETCH_EMAILS",
    prefix: 1,
    args_mention_guests: false,
    arg_effect: null,
    conn_status: "ready",
    access: "ask",
    trusted_disclosure: false,
    review_actions: ["write"],
    accounts: [{ id: "ca_fixture", composio_id: "ca_fixture", status: "active", connected_at: 1000 }],
    saved_standing: [],
    account_selector: "ca_fixture",
    coverage: "verified",
    policy_hard_deny: false,
    policy_mention_warning: false,
    reviews_search_text: false,
    private_context: "none",
    sensitive_scopes: null,
    has_alternate_account: false,
  };
  // Cross-app slug.
  assert.equal(wasmEvaluateBuiltinConnector({ ...base, slug: "OUTLOOK_LIST_MESSAGES" }).outcome, "refuse-read-only");
  // Read slug with arg_effect.
  assert.equal(wasmEvaluateBuiltinConnector({ ...base, arg_effect: { declared: "write" } }).outcome, "refuse-read-only");
  // Static action slug with arg_effect.
  assert.equal(wasmEvaluateBuiltinConnector({ ...base, slug: "GMAIL_SEND_EMAIL", arg_effect: { declared: "send" } }).outcome, "refuse-read-only");
  // Dynamic action slug without arg_effect or with disallowed kind.
  assert.equal(wasmEvaluateBuiltinConnector({ ...base, slug: "GMAIL_BATCH_MODIFY_MESSAGES" }).outcome, "refuse-read-only");
  assert.equal(wasmEvaluateBuiltinConnector({ ...base, slug: "GMAIL_BATCH_MODIFY_MESSAGES", arg_effect: { declared: "send" } }).outcome, "refuse-read-only");
  // Search read passed as built-in.
  assert.equal(wasmEvaluateBuiltinConnector({ ...base, slug: "COMPOSIO_SEARCH_WEB", prefix: 2 }).outcome, "refuse-read-only");
});

test("committed formal/decision-tables.json covers every core with consistent digests and counts", () => {
  const data = JSON.parse(readFileSync("formal/decision-tables.json", "utf8"));
  assert.equal(data.version, 1);
  const expectedTotals = {
    builtin_connector: 1_013_760, card_consent: 806_400, other_app: 405_504, host_write: 2_097_152,
    browser_open: 12_288, browser_click: 114_688, browser_type: 1_179_648, browser_press: 2_048, browser_pointer: 4_352,
    browser_upload: 1_024,
    desktop_fixed: 3, desktop_ref_activation: 24, desktop_coordinate_click: 576, desktop_drag_to_ref: 3,
    desktop_return_or_newline: 2_304, desktop_press_space: 48,
  };
  assert.deepEqual(Object.keys(data.cores).sort(), Object.keys(expectedTotals).sort());
  for (const [name, core] of Object.entries(data.cores)) {
    assert.match(core.sha256, /^[0-9a-f]{64}$/, name);
    assert.equal(core.totalInputs, expectedTotals[name], name);
    const sum = Object.values(core.counts).reduce((a, b) => a + b, 0);
    assert.equal(sum, core.totalInputs, name);
  }
});

test("parseKaniOutput accepts complete passing runs and rejects failures, truncations, and mismatches", () => {
  const valid = [
    "Checking harness kani_proofs::proof_alpha...",
    "VERIFICATION:- SUCCESSFUL",
    "Checking harness kani_proofs::proof_beta...",
    "VERIFICATION:- SUCCESSFUL",
    "Complete - 2 successfully verified harnesses, 0 failures, 2 total.",
  ].join("\r\n");
  assert.deepEqual(parseKaniOutput(valid), {
    harnesses: ["proof_alpha", "proof_beta"],
    succeeded: 2,
    failed: 0,
    total: 2,
  });

  assert.throws(
    () => parseKaniOutput(valid.replace("VERIFICATION:- SUCCESSFUL", "VERIFICATION:- FAILED").replace("2 successfully", "1 successfully").replace("0 failures", "1 failures")),
    /mismatch|failed/,
  );
  assert.throws(
    () => parseKaniOutput([
      "Checking harness kani_proofs::proof_alpha...",
      "Checking harness kani_proofs::proof_beta...",
      "VERIFICATION:- SUCCESSFUL",
      "Complete - 1 successfully verified harnesses, 0 failures, 1 total.",
    ].join("\n")),
    /Truncated Kani output/,
  );
  assert.throws(
    () => parseKaniOutput([
      "Checking harness kani_proofs::proof_alpha...",
      "VERIFICATION:- SUCCESSFUL",
    ].join("\n")),
    /Missing Kani summary line/,
  );
  assert.throws(
    () => parseKaniOutput(valid.replace("2 total.", "3 total.")),
    /summary mismatch/,
  );

  const summary = verifyPolicyEvidence();
  assert.equal(summary.exportCount, 15);
  assert.equal(summary.harnessCount, 42);
  assert.equal(summary.mutationCount, 36);
});
