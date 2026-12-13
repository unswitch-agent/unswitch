import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Chat } from "../shared/types.ts";
import { isScheduledCapabilityLocked } from "../shared/capabilities.ts";
import { scheduledConnectorEnabled } from "../shared/scheduled-connectors.ts";
import {
  reviewBrowserClick,
  reviewBrowserOpen,
  reviewBrowserPress,
  reviewBrowserType,
} from "../plugins/browser/review.ts";
import { browserInstructions } from "../plugins/browser/manifest.ts";
import { musicInstructions } from "../plugins/music/manifest.ts";
import { podcastInstructions } from "../plugins/podcast/manifest.ts";
import { standupInstructions } from "../plugins/standup/manifest.ts";
import { registerBuiltInPlugins } from "../plugins/index.ts";
import type { BrowserElementRef, BrowserSessionSnapshot } from "../server/broker/browser-authority.ts";
import type { ToolContext } from "../server/core/tools.ts";
import { buildSystemPrompt } from "../server/engine/prompt.ts";
import { LOCAL_USER, user } from "../server/store/db.ts";
import { toolsFor } from "../server/tools/resolve.ts";

function fakeCtx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    userId: LOCAL_USER,
    chatId: "chat_browser_review",
    chatTitle: "Hosted Browser Review Test",
    projectId: null,
    memoryAllowed: true,
    privateDataRead: false,
    externalUntrustedRead: false,
    ...overrides,
  };
}

function makeRef(patch: Partial<BrowserElementRef> = {}): BrowserElementRef {
  return {
    ref: "@e1",
    tag: "button",
    role: "button",
    name: "Next page",
    inputType: "",
    isPassword: false,
    isSubmit: false,
    isFileInput: false,
    isDownloadLink: false,
    formActionOrigin: "",
    disabled: false,
    readonly: false,
    href: "",
    ...patch,
  };
}

describe("Hosted Browser review policy & scheduled lockout", () => {
  it("locks Hosted Browser off in scheduled tasks", () => {
    assert.equal(isScheduledCapabilityLocked("browser"), true);
    assert.equal(scheduledConnectorEnabled(undefined, "browser"), false);
    assert.equal(scheduledConnectorEnabled({ browser: true }, "browser"), false);
  });

  it("enforces Web Policy, connector protection, and SSRF literals on browser_open", () => {
    const state = user(LOCAL_USER);
    const prevConns = state.connections;
    const prevRules = state.settings.webRules;
    try {
      state.connections = [
        {
          app: "gmail",
          name: "Gmail",
          vendor: "Google",
          description: "Email",
          state: "ready",
          reviewActions: [],
          standing: [],
          notes: [],
          webProtectionInstalled: true,
        },
      ];
      state.settings.webRules = [
        { target: "https://denied.example.test", scope: "site", access: "read", decision: "deny" },
      ];

      assert.equal(reviewBrowserOpen({ url: "file:///etc/passwd" }, fakeCtx(), undefined).outcome, "refuse");
      assert.equal(reviewBrowserOpen({ url: "http://127.0.0.1:43123" }, fakeCtx(), undefined).outcome, "refuse");
      assert.equal(reviewBrowserOpen({ url: "https://mail.google.com/mail/u/0/" }, fakeCtx(), undefined).outcome, "refuse");
      assert.equal(reviewBrowserOpen({ url: "https://denied.example.test/page" }, fakeCtx(), undefined).outcome, "refuse");

      const ask = reviewBrowserOpen({ url: "https://portal.example.test/pricing" }, fakeCtx(), undefined);
      assert.equal(ask.outcome, "ask");
      if (ask.outcome === "ask") {
        assert.match(JSON.stringify(ask.request.fields), /encrypted vault.*signed-in account/);
        assert.deepEqual(ask.request.browserSite, { origin: "https://portal.example.test", permission: "access" });
      }

      const active: BrowserSessionSnapshot = {
        scopeId: "scope_1",
        chatId: "chat_browser_review",
        controllerSessionId: "sess_1",
        mode: "agent",
        modeEpoch: 1,
        docEpoch: 1,
        pauseReason: null,
        turnActive: true,
        currentUrl: "https://portal.example.test/",
        currentTitle: "Portal",
        approvedOrigins: ["https://portal.example.test"],
        blockedOrigins: [],
        viewport: { width: 1280, height: 800 },
        metrics: {
          coldStartMs: 100,
          sandboxVerified: true,
          chromiumVersion: "136.0.0.0",
          requestsAllowed: 0,
          requestsDenied: 0,
          requestsFailed: 0,
          peakActiveWorkers: 0,
          framesReceived: 0,
          framesDropped: 0,
          lastFrameAgeMs: 0,
          lastInputLatencyMs: 0,
          stopDurationMs: null,
        },
      };
      assert.equal(reviewBrowserOpen({ url: "https://portal.example.test/docs" }, fakeCtx(), active).outcome, "allow");
      const snap = { ...active, sessionActions: true };
      const url = active.currentUrl;
      const ctx = fakeCtx({ privateDataRead: true });
      const click = (name: string, patch: Partial<BrowserElementRef> = {}) =>
        reviewBrowserClick({ ref: "@e1" }, ctx, makeRef({ name, isSubmit: true, ...patch }), url, snap);
      assert.deepEqual(click("Continue"), { outcome: "allow", browserSessionGranted: true });
      assert.equal(click("Submit").outcome, "allow");
      assert.equal(click("Submit payment").outcome, "ask");
      assert.equal(click("Purchase").outcome, "ask");
      assert.equal(click("Delete").outcome, "ask");
      assert.equal(click("Continue", { formActionOrigin: "https://other.example.test" }).outcome, "ask");
      assert.equal(reviewBrowserOpen({ url: "https://other.example.test" }, ctx, snap).outcome, "ask");
      assert.equal(reviewBrowserType({ ref: "@e1", text: "hello" }, ctx, makeRef({ isPassword: true }), url, snap).outcome, "refuse");
      assert.equal(reviewBrowserPress({ key: "Enter" }, ctx, url, snap).outcome, "allow");
      assert.equal(reviewBrowserPress({ key: "Enter" }, ctx, url, { ...snap, chatId: "other" }).outcome, "ask");
      assert.equal(reviewBrowserPress({ key: "Enter" }, ctx, url, { ...snap, approvedOrigins: [] }).outcome, "ask");
    } finally {
      state.connections = prevConns;
      state.settings.webRules = prevRules;
    }
  });

  it("gates browser_click by ref validity, disabled/file/download/password controls, and committing phrases", () => {
    const ctx = fakeCtx();
    // Raw coords / invalid ref refused.
    assert.equal(reviewBrowserClick({ ref: "100,200" }, ctx, undefined, "https://portal.example.test/").outcome, "refuse");
    assert.equal(reviewBrowserClick({ ref: "@e1" }, ctx, makeRef({ isFileInput: true }), "https://portal.example.test/").outcome, "refuse");
    assert.equal(reviewBrowserClick({ ref: "@e1" }, ctx, makeRef({ isDownloadLink: true }), "https://portal.example.test/").outcome, "refuse");
    assert.equal(reviewBrowserClick({ ref: "@e1" }, ctx, makeRef({ isPassword: true }), "https://portal.example.test/").outcome, "refuse");

    // Benign navigation control on same origin allowed.
    assert.equal(reviewBrowserClick({ ref: "@e1" }, ctx, makeRef({ name: "Show details" }), "https://portal.example.test/").outcome, "allow");

    // Destructive / submit / cross-origin controls ask one-time supervised review.
    for (const riskyRef of [
      makeRef({ name: "Place order" }),
      makeRef({ name: "Excluir conta" }),
      makeRef({ name: "Confirm" }),
      makeRef({ name: "Go", isSubmit: true }),
      makeRef({ name: "External", href: "https://other.example.test/pay" }),
    ]) {
      const r = reviewBrowserClick({ ref: "@e1" }, ctx, riskyRef, "https://portal.example.test/");
      assert.equal(r.outcome, "ask");
      if (r.outcome === "ask") {
        assert.equal(r.request.noAlways, true);
        assert.equal(r.request.oneTimeReason, "browser-committing-action");
      }
    }
  });

  it("refuses password typing and gates risky/private/submitting typing and keys", () => {
    const ctx = fakeCtx();
    assert.equal(
      reviewBrowserType({ ref: "@e2", text: "hunter2" }, ctx, makeRef({ ref: "@e2", isPassword: true }), "https://portal.example.test/").outcome,
      "refuse",
    );
    assert.equal(
      reviewBrowserType({ ref: "@e1", text: "laptop stand" }, ctx, makeRef({ tag: "input", role: "textbox", name: "Search" }), "https://portal.example.test/").outcome,
      "allow",
    );
    const submitType = reviewBrowserType(
      { ref: "@e1", text: "laptop stand", pressEnter: true },
      ctx,
      makeRef({ tag: "input", role: "textbox", name: "Search" }),
      "https://portal.example.test/",
    );
    assert.equal(submitType.outcome, "ask");

    const privateType = reviewBrowserType(
      { ref: "@e1", text: "hello" },
      fakeCtx({ privateDataRead: true }),
      makeRef({ tag: "input", role: "textbox", name: "Note" }),
      "https://portal.example.test/",
    );
    assert.equal(privateType.outcome, "ask");

    assert.equal(reviewBrowserPress({ key: "Tab" }, ctx, "https://portal.example.test/").outcome, "allow");
    const enterRes = reviewBrowserPress({ key: "Enter" }, ctx, "https://portal.example.test/");
    assert.equal(enterRes.outcome, "ask");
  });

  it("translates browser warnings independently of the control and text being reviewed", () => {
    const settings = user(LOCAL_USER).settings;
    const original = settings.locale;
    try {
      settings.locale = "pt-BR";
      const card = reviewBrowserType(
        { ref: "@e1", text: "delete {brand}" },
        fakeCtx(),
        makeRef({ tag: "input", role: "textbox", name: "Search {brand}" }),
        "https://portal.example.test/",
      );
      assert.equal(card.outcome, "ask");
      assert.equal(card.request.title, "Digitar em “Search {brand}”");
      assert.equal(card.request.body, "delete {brand}");
      assert.ok(card.request.fields.some(field => field.label === "Aviso" && field.value.includes('expressão de risco "delete"')));
      assert.equal(card.request.noAlways, true);
    } finally {
      settings.locale = original;
    }
  });

  it("scopes saved AI typing to ordinary fields on one origin and keeps sensitive disclosures one-time", async () => {
    const { changeBrowserSite } = await import("../server/store/browser-sites.ts");
    const { applyDisclosureReview } = await import("../server/disclosure/policy.ts");
    const origin = "https://portal.example.test";
    const grant = { origin, permission: "typing" as const };
    const ctx = fakeCtx({ privateDataRead: true });
    const field = makeRef({ tag: "textarea", role: "textbox" });
    const args = { ref: "@e1", text: "First line\nSecond line" };
    const first = reviewBrowserType(args, ctx, field, origin);
    assert.equal(first.outcome, "ask");
    if (first.outcome !== "ask") return;
    assert.deepEqual(first.request.browserSite, grant);
    const effect = { destination: origin, outgoing: args, card: first.request };
    const high = applyDisclosureReview(first, effect, "high", "en");
    assert.ok(high.outcome === "ask" && high.request.noAlways);
    const allowed = { outcome: "allow" as const, browserSessionGranted: true };
    const withSession = { ...effect, card: { ...first.request, browserSession: { origin, revision: 0, scopeId: "demo", actions: true as const } } };
    assert.equal(applyDisclosureReview(allowed, withSession, "uncertain", "en").outcome, "allow");
    const sensitive = applyDisclosureReview(allowed, withSession, "high", "en");
    assert.ok(sensitive.outcome === "ask" && sensitive.request.noAlways && !sensitive.request.browserSession);
    await changeBrowserSite(LOCAL_USER, grant, true);
    try {
      const next = reviewBrowserType(args, ctx, field, origin + "/another-page");
      assert.equal(next.outcome, "allow");
      assert.equal(applyDisclosureReview(next, effect, "uncertain", "en").outcome, "allow");
      assert.equal(applyDisclosureReview(next, effect, "high", "en").outcome, "ask");
      assert.equal(reviewBrowserOpen({ url: origin }, ctx, undefined).outcome, "ask");
      for (const other of ["http://portal.example.test", "https://other.portal.example.test"]) {
        assert.equal(reviewBrowserType(args, ctx, field, other).outcome, "ask");
      }
      assert.equal(reviewBrowserType(args, ctx, { ...field, isPassword: true }, origin).outcome, "refuse");
      assert.equal(reviewBrowserType(args, ctx, { ...field, formActionOrigin: "https://other.example.test" }, origin).outcome, "ask");
      assert.equal(reviewBrowserType({ ...args, pressEnter: true }, ctx, field, origin).outcome, "ask");
    } finally {
      await changeBrowserSite(LOCAL_USER, grant, false);
    }
    assert.equal(reviewBrowserType(args, ctx, field, origin).outcome, "ask");
  });

  it("exposes all browser_* tools when enabled and prioritizes Hosted Browser over Computer Use in prompts", async () => {
    registerBuiltInPlugins();
    const state = user(LOCAL_USER);
    const prevBrowser = state.enabledExtensions.browser;
    const prevFf = state.enabledExtensions.fastforward;
    const dummyChat: Chat = {
      id: "chat_browser_prompt",
      title: "Browser Routing",
      projectId: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      model: null,
      pinned: false,
      memoryPaused: false,
      running: false,
      waiting: null,
      preview: "",
    };
    try {
      state.enabledExtensions.browser = true;
      state.enabledExtensions.fastforward = true;

      const tools = await toolsFor(LOCAL_USER, dummyChat);
      const browserNames = tools.map((t) => t.name).filter((n) => n.startsWith("browser_")).sort();
      assert.deepEqual(browserNames, [
        "browser_click",
        "browser_close",
        "browser_navigate",
        "browser_open",
        "browser_press",
        "browser_request_takeover",
        "browser_scroll",
        "browser_select",
        "browser_snapshot",
        "browser_type",
        "browser_upload",
      ]);

      const promptWithBrowser = buildSystemPrompt(state, LOCAL_USER, dummyChat, { always: [], relevant: [] });
      assert.match(promptWithBrowser, /browser_open/);
      assert.match(promptWithBrowser, /Hosted Browser/i);
      assert.match(promptWithBrowser, /browser_request_takeover/);

      state.enabledExtensions.browser = false;
      const toolsDisabled = await toolsFor(LOCAL_USER, dummyChat);
      assert.equal(toolsDisabled.some((t) => t.name.startsWith("browser_")), false);
      const promptWithoutBrowser = buildSystemPrompt(state, LOCAL_USER, dummyChat, { always: [], relevant: [] });
      assert.match(promptWithoutBrowser, /Hosted Browser \(not enabled yet\)/);
      assert.match(promptWithoutBrowser, /recommend enabling Hosted Browser under Skills & Plugins/);

      // Public web page reading must always prefer web_fetch first and never require Hosted Browser.
      for (const promptText of [promptWithBrowser, promptWithoutBrowser]) {
        assert.match(promptText, /ALWAYS use.*web_fetch.*never (?:use or )?require Hosted Browser/i);
        assert.match(promptText, /interactive browsing|interactive website tasks/i);
      }

      const webFetch = tools.find((t) => t.name === "web_fetch");
      const browserOpen = tools.find((t) => t.name === "browser_open");
      assert.ok(webFetch, "web_fetch must be registered");
      assert.ok(browserOpen, "browser_open must be registered when Hosted Browser is enabled");
      assert.match(webFetch.description, /default tool for reading any public/i);
      assert.match(webFetch.description, /before considering Hosted Browser/i);
      assert.match(browserOpen.description, /ONLY when interactive browsing/i);
      assert.match(browserOpen.description, /Do NOT use this just to read a public article/i);
      assert.match(browserOpen.description, /use web_fetch instead/i);

      const bInstr = browserInstructions();
      assert.match(bInstr, /ALWAYS use `web_fetch`.*FIRST/i);
      assert.match(bInstr, /do NOT use `browser_open` just to read a public URL/i);
      assert.doesNotMatch(bInstr, /For ANY request to visit, open, navigate, or interact with a website/i);

      for (const audioInstr of [standupInstructions(true), podcastInstructions("standard"), musicInstructions(true)]) {
        assert.match(audioInstr, /read public links directly with web_fetch rather than Hosted Browser/i);
      }
    } finally {
      if (prevBrowser === undefined) delete state.enabledExtensions.browser;
      else state.enabledExtensions.browser = prevBrowser;
      if (prevFf === undefined) delete state.enabledExtensions.fastforward;
      else state.enabledExtensions.fastforward = prevFf;
    }
  });
});
