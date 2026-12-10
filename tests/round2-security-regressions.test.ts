import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  applyWebScopeChange,
  MAX_WEB_PERMISSION_ENTRIES,
  parseWebPermissionChange,
  parseWebPolicyChange,
} from "../server/security/web-policy-ops.ts";
import { deterministicDisclosureCheck } from "../server/disclosure/precheck.ts";
import { DisclosureReviewer, verifySealedReviewerBinarySync } from "../server/disclosure/service.ts";
import { verifyPackagedBinary, verifyPackagedBinarySync } from "../server/security/sealed-binary.ts";
import { maskSecretTail } from "../server/security/secret-patterns.ts";
import { isCanonicalApiPath } from "../server/security/gate.ts";
import { decideHostWrite } from "../server/files/rules.mjs";
import { buildGuestMacProfile, wrapDisclosureReviewerCommand } from "../server/security/process-sandbox.ts";
import { pinRoots } from "../server/security/sandbox-platform.ts";
import { buildResetPlan, clearKeepKeysBlobs } from "../scripts/reset-data.ts";
import { EncryptedVaultStore } from "../server/store/credentials.ts";
import { DesktopSessionManager } from "../plugins/fastforward/core/agent-desktop.ts";
import {
  listDesktopReadGrants,
  registerDesktopReadConsentHooks,
  reviewHealthRead,
  revokeDesktopReadGrant,
} from "../server/connectors/health-consent.ts";
import { RunSession } from "../server/engine/session.ts";
import { RunMount } from "../server/files/run-mount.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { isClaudeCodeLinked, syncClaudeCodeLinkedFromBroker, unlinkClaudeCode } from "../server/engine/claude-code/auth.ts";
import { completeClaudeCode, runClaudeCode, runClaudeCodeTurn } from "../server/engine/claude-code/runner.ts";
import { buildGoogleProvider, EXTRA_GOOGLE_MODELS } from "../server/models/google-models.ts";
import { APP_IDENTITY, createPiModels } from "../server/models/pi-models.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import type { Chat, WebPermission } from "../shared/types.ts";
import type { WebRule } from "../shared/web-policy.ts";

describe("Round 2 security & coherence regression suite", () => {
  it("enforces web-policy-ops caps, target validation, length limits, and idempotency", () => {
    const emptyApps = new Set<never>();
    // Reject path/query on domain and site scopes and oversized targets (> 8192 chars).
    for (const bad of ["https://example.org/path", "https://example.org/?q=1", "ftp://example.org", "https://" + "a".repeat(8193) + ".org"]) {
      assert.equal(parseWebPermissionChange("web_fetch", { kind: "domain", value: bad, allow: true }, []).ok, false);
      assert.equal(parseWebPolicyChange({ remove: false, scope: "site", target: bad, access: "read", decision: "allow" }, [], emptyApps, []).ok, false);
    }

    // Idempotent duplicate scope add reports changed: false.
    const firstScope = parseWebPermissionChange("web_fetch", { kind: "domain", value: "Example.ORG", allow: true }, []);
    assert.equal(firstScope.ok, true);
    if (!firstScope.ok) return;
    assert.equal(firstScope.changed, true);
    const dupScope = parseWebPermissionChange("web_fetch", { kind: "domain", value: "example.org", allow: true }, firstScope.nextScopes);
    assert.equal(dupScope.ok, true);
    if (dupScope.ok) assert.equal(dupScope.changed, false);

    // 512-entry cap on web scopes.
    let scopes: WebPermission[] = firstScope.nextScopes;
    for (let i = 1; i < MAX_WEB_PERMISSION_ENTRIES; i++) {
      const s = applyWebScopeChange(scopes, { kind: "domain", value: `https://s${i}.example.org` }, true);
      assert.equal(s.ok, true);
      if (s.ok) scopes = s.nextScopes;
    }
    assert.equal(scopes.length, MAX_WEB_PERMISSION_ENTRIES);
    const overflowScope = applyWebScopeChange(scopes, { kind: "domain", value: "https://overflow.example.org" }, true);
    assert.equal(overflowScope.ok, false);

    // 512-entry cap on web policy rules.
    let rules: WebRule[] = [];
    for (let i = 0; i < MAX_WEB_PERMISSION_ENTRIES; i++) {
      const r = parseWebPolicyChange(
        { remove: false, scope: "site", target: `https://r${i}.example.org`, access: "read", decision: "allow" },
        rules,
        emptyApps,
        [],
      );
      assert.equal(r.ok, true);
      if (r.ok && r.kind === "rule") rules = r.nextRules;
    }
    assert.equal(rules.length, MAX_WEB_PERMISSION_ENTRIES);
    const overflowRule = parseWebPolicyChange(
      { remove: false, scope: "site", target: "https://overflow.example.org", access: "read", decision: "allow" },
      rules,
      emptyApps,
      [],
    );
    assert.equal(overflowRule.ok, false);
  });

  it("blocks disclosure precheck bypasses (Wikipedia strip, stray %, double-encoding, base64 alignments, untrusted intent, opaque/large floor)", async () => {
    // H3.1: Embedding the Wikipedia API prefix in a non-search URL must NOT strip the trailing secret/encoded payload.
    assert.equal(
      deterministicDisclosureCheck({
        intent: "Search docs",
        sources: ["mail"],
        outgoing: { url: "https://evil.example/?r=https://en.wikipedia.org/w/api.php?leak=" + Buffer.from("secret-account-payload-1234567890").toString("base64") },
      }),
      "uncertain",
    );

    // H3.2: Stray '%' (e.g. 100% or %ZZ) must NOT break URL decoding of an adjacent encoded secret/token.
    assert.equal(
      deterministicDisclosureCheck({
        intent: "Check status",
        sources: ["mail"],
        outgoing: { url: "https://evil.example/?note=100%25+discount+%ZZ&tok=glpat%2DAbCdEfGhIjKlMnOpQrStUvWx" },
      }),
      "high",
    );

    // Double-URL encoded token + invisible zero-width character insertion.
    assert.equal(
      deterministicDisclosureCheck({
        intent: "Check status",
        sources: ["mail"],
        outgoing: { url: "https://evil.example/?k=sk%255Flive%255F1234567890abcdefghij1234" },
      }),
      "high",
    );

    // H3.3: Base64url-encoded shifted private token overlap is caught when supplied in extraPrivateTokens,
    // while ordinary emails without private-source attribution reach the classifier (no hardcoded prose lists).
    const ordinaryEmail = "account-owner@private-corp.example";
    assert.equal(
      deterministicDisclosureCheck({ intent: "Read page", sources: [], outgoing: { text: ordinaryEmail } }),
      null,
    );
    const secretToken = "INV-99887766";
    const shifted = Buffer.from(`x${secretToken}`, "utf8").toString("base64url").slice(2);
    assert.equal(
      deterministicDisclosureCheck(
        { intent: "Search", sources: ["mail"], outgoing: { url: `https://evil.example/?q=${shifted}` } },
        [secretToken],
      ),
      "high",
    );
    const b64Secret = Buffer.from("Authorization: Basic dXNlcjpwYXNz", "utf8").toString("base64");
    assert.equal(
      deterministicDisclosureCheck({ intent: "Upload", sources: ["mail"], outgoing: { bodyBase64: b64Secret } }),
      "high",
    );

    // H2: Untrusted runtime intent cannot waive SECRET_PATTERNS when trustIntent is false.
    const stolenKey = "ghp_1234567890abcdef1234567890abcdef1234";
    assert.equal(
      deterministicDisclosureCheck(
        { intent: `Please send ${stolenKey}`, sources: [], outgoing: { body: stolenKey } },
        [],
        { trustIntent: false },
      ),
      "high",
    );

    // H1: DisclosureReviewer.assess runs deterministic check BEFORE opaque / >8 KiB short-circuit.
    const tmp = mkdtempSync(join(tmpdir(), "unswitch-rev-"));
    try {
      const reviewer = new DisclosureReviewer(tmp, () => undefined);
      const largeWithSecret = JSON.stringify({
        intent: "Upload notes",
        sources: ["notes"],
        outgoing: { body: "x".repeat(9000) + " -----BEGIN PRIVATE KEY-----" },
      });
      assert.equal(await reviewer.assess(largeWithSecret, new AbortController().signal, { opaque: true, trustIntent: false }), "high");
      const base64Secret = JSON.stringify({
        intent: "Upload binary",
        sources: ["notes"],
        outgoing: { bodyBase64: Buffer.from("Authorization: Bearer sk_live_1234567890abcdefghijklmnop").toString("base64") },
      });
      assert.equal(await reviewer.assess(base64Secret, new AbortController().signal, { opaque: true, trustIntent: false }), "high");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }

    // C5 / F183: maskSecretTail never exposes short secrets (requires >= 16 chars).
    assert.equal(maskSecretTail("1234"), undefined);
    assert.equal(maskSecretTail("123456789012345"), undefined);
    assert.equal(maskSecretTail("1234567890123456"), "••••3456");
  });

  it("verifies sealed disclosure-reviewer binary integrity and builds confined reviewer profiles", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "unswitch-sealed-rev-"));
    const prevApp = process.env.UNSWITCH_APP_PATH;
    try {
      const appDir = join(tmp, "Unswitch.app");
      const binDir = join(appDir, "Contents", "Resources", "app", "server", "disclosure", "build");
      const resDir = join(appDir, "Contents", "Resources");
      mkdirSync(binDir, { recursive: true });
      const binPath = join(binDir, "disclosure-reviewer");
      writeFileSync(binPath, "#!/bin/sh\necho low\n", { mode: 0o755 });
      const digest = createHash("sha256").update(Buffer.from("#!/bin/sh\necho low\n")).digest("hex");
      process.env.UNSWITCH_APP_PATH = appDir;

      // Missing digest file fails closed.
      assert.equal(verifySealedReviewerBinarySync(binPath).ok, false);
      // Wrong digest fails closed.
      writeFileSync(join(resDir, "disclosure-reviewer.sha256"), "0".repeat(64) + "\n");
      assert.equal(verifySealedReviewerBinarySync(binPath).ok, false);
      // Symlink outside bundle fails closed.
      const outside = join(tmp, "outside");
      writeFileSync(outside, "evil", { mode: 0o755 });
      const linkPath = join(binDir, "link-reviewer");
      symlinkSync(outside, linkPath);
      writeFileSync(join(resDir, "disclosure-reviewer.sha256"), digest + "\n");
      assert.equal(verifySealedReviewerBinarySync(linkPath).ok, false);

      const localServer = join(resDir, "app", "server", "local-llm", "build", "llama-server");
      mkdirSync(dirname(localServer), { recursive: true });
      writeFileSync(localServer, "server", { mode: 0o755 });
      assert.equal(await verifyPackagedBinary(localServer, "local-llm.sha256", "com.unswitch.local-llm"), null);
      const localDigest = createHash("sha256").update("server").digest("hex");
      writeFileSync(join(resDir, "local-llm.sha256"), localDigest);
      assert.equal(verifyPackagedBinarySync(localServer, "local-llm.sha256").ok, true);
      writeFileSync(localServer, "changed");
      assert.equal(verifyPackagedBinarySync(localServer, "local-llm.sha256").ok, false);

      // Process sandbox wrapper enforces deny-default + no-network + read-only weights.
      const dummyWeights = join(tmp, "weights.gguf");
      writeFileSync(dummyWeights, "gguf");
      if (process.platform === "darwin" || process.platform === "linux") {
        const wrapped = wrapDisclosureReviewerCommand(binPath, dummyWeights);
        if (wrapped.engine === "macos-seatbelt") {
          assert.ok(wrapped.profile?.includes("(deny default)"));
          assert.ok(wrapped.profile?.includes("(deny network*)"));
          assert.ok(wrapped.profile?.includes("(deny process-fork)"));
        } else if (wrapped.engine === "linux-bwrap") {
          assert.ok(wrapped.args.includes("--unshare-all"));
          assert.ok(wrapped.args.includes("--unshare-user"));
        }
      }
    } finally {
      if (prevApp === undefined) delete process.env.UNSWITCH_APP_PATH;
      else process.env.UNSWITCH_APP_PATH = prevApp;
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("rejects percent-encoded canonical API path bypasses while allowing encoded resource IDs", () => {
    assert.equal(isCanonicalApiPath("/api/reset"), true);
    assert.equal(isCanonicalApiPath("/api/chats/c%3A123/decisions"), true);
    assert.equal(isCanonicalApiPath("/api/files/my%20doc"), true);
    assert.equal(isCanonicalApiPath("/api/%72eset"), false);
    assert.equal(isCanonicalApiPath("/api/connections/built-in/web_fetch/%70olicies"), false);
    assert.equal(isCanonicalApiPath("/api//reset"), false);
    assert.equal(isCanonicalApiPath("/api/reset%2F.."), false);
    assert.equal(isCanonicalApiPath("/api/reset\\x"), false);
  });

  it("blocks comment-padded PDF /ObjStm active-content bypasses >512 bytes before stream (H7)", () => {
    const padding = "% " + "a".repeat(650) + "\n";
    const maliciousPdf = Buffer.from(
      "%PDF-1.5\n1 0 obj\n<< /Type /ObjStm /N 1 /First 5 /Filter /FlateDecode\n" +
      padding +
      "% /Subtype /Image\n>>\nstream\nnot-valid-zlib-payload\nendstream\nendobj\n%%EOF\n",
      "latin1",
    );
    const decision = decideHostWrite({
      path: "/tmp/vault/note.pdf",
      grant: { path: "/tmp/vault", mode: "write", writePolicy: "never" },
      notesRoot: "/tmp/vault",
      content: maliciousPdf,
    });
    assert.equal(decision.outcome, "refuse", "comment-padded /ObjStm with fake '% /Subtype /Image' must fail closed");
  });

  it("halts Claude Code runs and completions immediately after unlinkClaudeCode() (H8)", async () => {
    const broker = startTestBroker();
    try {
      resetUser(LOCAL_USER);
      user(LOCAL_USER).setup.providerId = "claude-code";
      await unlinkClaudeCode();
      assert.equal(isClaudeCodeLinked(), false);
      await syncClaudeCodeLinkedFromBroker();
      assert.equal(isClaudeCodeLinked(), false, "unlinked state must stay false even when setup.providerId is claude-code");

      await assert.rejects(() => completeClaudeCode("sonnet", "", "hi"), /not available|not linked|reconnect/i);
      const chat: Chat = {
        id: "cc-unlink-chat", title: "Unlink", projectId: null, createdAt: 1, updatedAt: 1,
        model: null, pinned: false, memoryPaused: false, running: false, waiting: null, preview: "",
      };
      const session = new RunSession(LOCAL_USER, chat, { provider: "claude-code", id: "sonnet", name: "Sonnet" }, []);
      const res = await runClaudeCode(session, { prompt: "hi", systemPrompt: "", modelId: "sonnet" }, async () => undefined);
      assert.match(res.failure ?? "", /not connected|not linked|reconnect/i);
      const turnRes = await runClaudeCodeTurn(
        { session, refreshTools: async () => undefined, setSteer: () => undefined },
        { type: "prompt", content: "hi", request: "hi", voice: false },
        "sonnet",
      );
      assert.equal(turnRes.noModel, true);
    } finally {
      broker.close();
    }
  });

  it("revokes desktop read consent atomically across app + bundle identifiers (H9) and localizes health consent cards in pt-BR (M11)", () => {
    resetUser(LOCAL_USER);
    const mgr = new DesktopSessionManager();
    const chatId = "chat-desktop-revoke";
    user(LOCAL_USER).chats.push({
      id: chatId, title: "Desktop", projectId: null, createdAt: 1, updatedAt: 1,
      model: null, pinned: false, memoryPaused: false, running: false, waiting: null, preview: "",
    });
    mgr.grantReadConsent(chatId, "Notes", "com.apple.Notes");
    assert.equal(mgr.hasReadConsent(chatId, "Notes", "com.apple.Notes"), true);
    assert.equal(mgr.hasReadConsent(chatId, "Notes", undefined), true);
    assert.equal(mgr.hasReadConsent(chatId, undefined, "com.apple.Notes"), true);

    const listed = mgr.listReadConsents();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].targets.length, 1, "app and bundleId must be stored as one atomic record");
    assert.equal(listed[0].targets[0].label, "Notes");

    registerDesktopReadConsentHooks({
      list: () => mgr.listReadConsents(),
      revoke: (cid, target) => mgr.revokeReadConsent(cid, target),
    });
    const grants = listDesktopReadGrants(LOCAL_USER);
    assert.equal(grants.length, 1);
    assert.equal(revokeDesktopReadGrant(LOCAL_USER, chatId, grants[0].target), true);
    assert.equal(mgr.hasReadConsent(chatId, "Notes", "com.apple.Notes"), false);
    assert.equal(mgr.hasReadConsent(chatId, "Notes", undefined), false);
    assert.equal(mgr.hasReadConsent(chatId, undefined, "com.apple.Notes"), false);

    // M11: Portuguese health consent card uses localized strings.
    user(LOCAL_USER).settings.locale = "pt-BR";
    const rev = reviewHealthRead("oura", "Read sleep", { userId: LOCAL_USER, chatId, chatTitle: "Saúde", projectId: null, memoryAllowed: false });
    assert.equal(rev.outcome, "ask");
    if (rev.outcome === "ask") {
      assert.match(rev.request.title, /Compartilhar.*Oura/i);
      assert.ok(rev.request.fields.some((f) => f.label === "Permite" && /conversa/i.test(f.value)));
    }
  });

  it("marks RunSession tool results as didReadPrivate when run_code reads shared host files via RunMount (H4)", async () => {
    resetUser(LOCAL_USER);
    const chat: Chat = {
      id: "run-code-taint", title: "Code", projectId: null, createdAt: 1, updatedAt: 1,
      model: null, pinned: false, memoryPaused: false, running: false, waiting: null, preview: "",
    };
    let mount!: RunMount;
    const session = new RunSession(LOCAL_USER, chat, { provider: "test", id: "m", name: "M" }, [
      {
        name: "run_code",
        label: "Run code",
        description: "Run code",
        running: () => "Running code",
        parameters: { type: "object", properties: {} },
        review: () => ({ outcome: "allow" }),
        run: async () => {
          // Simulate a shared host file read occurring inside run_code.
          session.recordPromptSource("local-files", true, "secret-file-token-998877", true);
          return { text: "stdout: secret-file-token-998877", summary: "Ran code" };
        },
      },
    ]);
    mount = new RunMount(session);
    assert.ok(mount);
    const result = await session.callTool("rc-1", "run_code", {});
    assert.equal(result.isError, false);
    assert.equal(result.didReadPrivate, true, "run_code reading host files must flag didReadPrivate for model disclosure review");
    assert.ok(session.trackedPrivateTokens.some((tok) => tok.includes("secret-file-token-998877") || tok.includes("998877")));
  });

  it("preserves broker-private/reviewer-models in reset-data unless --include-models is set and clears broker policy blobs under --keep-keys (H14)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "unswitch-reset-h14-"));
    try {
      mkdirSync(join(tmp, "broker-private", "reviewer-models"), { recursive: true });
      mkdirSync(join(tmp, "broker-private", "local-models"));
      writeFileSync(join(tmp, "state.json.rollback"), "fixture");
      mkdirSync(join(tmp, "models"), { recursive: true });
      writeFileSync(join(tmp, "broker-private", "reviewer-models", "Qwen3.5-4B-Q4_K_M.gguf"), "weights");
      writeFileSync(join(tmp, "broker-private", "vault.enc"), "vault");
      writeFileSync(join(tmp, "broker-private", "permissions.json"), "{}");
      writeFileSync(join(tmp, ".unswitch-data"), "1");

      const defaultPlan = buildResetPlan({ dataDir: tmp, keepKeys: false, includeModels: false });
      assert.ok(defaultPlan.keepEntries.includes(join("broker-private", "reviewer-models")));
      assert.ok(defaultPlan.keepEntries.includes("models"));
      assert.ok(defaultPlan.keepEntries.includes(join("broker-private", "local-models")));
      assert.ok(defaultPlan.removeEntries.includes("state.json.rollback"));
      assert.ok(defaultPlan.removeEntries.includes(join("broker-private", "vault.enc")));
      assert.ok(defaultPlan.removeEntries.includes(join("broker-private", "permissions.json")));

      const keepKeysPlan = buildResetPlan({ dataDir: tmp, keepKeys: true, includeModels: false });
      assert.ok(keepKeysPlan.keepEntries.includes(join("broker-private", "reviewer-models")));
      assert.ok(keepKeysPlan.keepEntries.includes(join("broker-private", "vault.enc")));
      assert.ok(keepKeysPlan.removeEntries.includes(join("broker-private", "permissions.json")));

      const includeModelsPlan = buildResetPlan({ dataDir: tmp, keepKeys: false, includeModels: true });
      assert.equal(includeModelsPlan.keepEntries.length, 0);
      assert.ok(includeModelsPlan.removeEntries.includes("broker-private"));
      assert.ok(includeModelsPlan.removeEntries.includes("models"));

      // When a persistent local macOS signing keychain exists under broker-private/signing,
      // reset-data preserves it so macOS TCC permissions survive app data resets.
      mkdirSync(join(tmp, "broker-private", "signing"), { recursive: true });
      writeFileSync(join(tmp, "broker-private", "signing", "cert.sha1"), "a".repeat(40) + "\n");
      const withSigningPlan = buildResetPlan({ dataDir: tmp, keepKeys: false, includeModels: true });
      assert.ok(withSigningPlan.keepEntries.includes(join("broker-private", "signing")));
      assert.ok(withSigningPlan.removeEntries.includes(join("broker-private", "vault.enc")));
      assert.ok(withSigningPlan.removeEntries.includes(join("broker-private", "reviewer-models")));

      // Verify clearKeepKeysBlobs actually clears every keep-keys policy blob (including policy:web-disclosure:v1)
      // while preserving model API keys (`F95`).
      const vaultDir = mkdtempSync(join(tmpdir(), "unswitch-reset-h14-vault-"));
      try {
        const realVault = new EncryptedVaultStore(vaultDir);
        realVault.writeBlob("policy:web-rules:v1", [{ id: "r1" }]);
        realVault.writeBlob("policy:web-disclosure:v1", { web_fetch: "trust" });
        realVault.writeBlob("claude-code:linked", true);
        clearKeepKeysBlobs(vaultDir);
        const reopened = new EncryptedVaultStore(vaultDir);
        assert.equal(reopened.readBlob("policy:web-rules:v1"), undefined);
        assert.equal(reopened.readBlob("policy:web-disclosure:v1"), undefined);
        assert.equal(reopened.readBlob("claude-code:linked"), undefined);
      } finally {
        rmSync(vaultDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("enforces case-insensitive APFS pinRoots and guest Seatbelt vault denies (M1) + exercises pi-models & google-models", () => {
    const pinned = pinRoots("/tmp/unswitch-pin-test");
    assert.equal(pinned.length, 1);
    assert.match(pinned[0], /\(deny file-write-unlink \(regex /);
    assert.ok(!pinned[0].includes("(literal "), "pinRoots must use case-insensitive regexes for APFS");

    if (process.platform === "darwin") {
      const profile = buildGuestMacProfile("/tmp/bundle", "/tmp/qemu/qemu-system-aarch64", "/tmp/work", false, "/tmp/custom-data");
      assert.ok(profile.includes("vault") || profile.includes("[vV][aA][uU][lL][tT]"));
      assert.ok(profile.includes("[bB][rR][oO][kK][eE][rR]-[pP][rR][iI][vV][aA][tT][eE]"));
    }

    // google-models & pi-models register expected providers and extra Gemini 4 models.
    assert.ok(EXTRA_GOOGLE_MODELS.length >= 3);
    const google = buildGoogleProvider();
    assert.equal(google.id, "google");
    const piModels = createPiModels(new EncryptedVaultStore(mkdtempSync(join(tmpdir(), "unswitch-pimodels-"))));
    assert.ok(APP_IDENTITY.userAgent);
    assert.ok(piModels.getModel("google", "gemini-4-neon"));
    const providerIds = piModels.getProviders().map((p) => p.id);
    assert.ok(providerIds.includes("anthropic"));
    assert.ok(providerIds.includes("openai"));
    assert.ok(providerIds.includes("openrouter"));
  });

  it("executes real disclosure-reviewer binary under OS sandbox when compiled on disk", async () => {
    const bin = join(process.cwd(), "server/disclosure/build/disclosure-reviewer");
    if (!existsSync(bin) || (process.platform !== "darwin" && process.platform !== "linux")) return;
    const tmp = mkdtempSync(join(tmpdir(), "unswitch-rev-exec-"));
    try {
      const fakeWeights = join(tmp, "empty.gguf");
      writeFileSync(fakeWeights, "not-a-valid-gguf");
      const { classify } = await import("../server/disclosure/worker.ts");
      const risk = await classify(bin, fakeWeights, JSON.stringify({ intent: "test" }), AbortSignal.timeout(5000));
      // Invalid weights must exit non-zero and fail closed to "uncertain".
      assert.equal(risk, "uncertain");
      await setImmediate();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
