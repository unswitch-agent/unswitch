import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Chat } from "../shared/types.ts";
import { isScheduledCapabilityLocked } from "../shared/capabilities.ts";
import { scheduledConnectorEnabled } from "../shared/scheduled-connectors.ts";
import {
  reviewBrowserClick,
  reviewBrowserOpen,
  reviewBrowserPointer,
  reviewBrowserPress,
  reviewBrowserType,
} from "../plugins/browser/review.ts";
import { browserInstructions } from "../plugins/browser/manifest.ts";
import { browserTools } from "../plugins/browser/tools.ts";
import { browserAddress } from "../shared/browser-navigation.ts";
import { resolveCardConsent } from "../server/security/card-consent.ts";
import { musicInstructions } from "../plugins/music/manifest.ts";
import { podcastInstructions } from "../plugins/podcast/manifest.ts";
import { standupInstructions } from "../plugins/standup/manifest.ts";
import { registerBuiltInPlugins } from "../plugins/index.ts";
import type { BrowserElementRef, BrowserSessionSnapshot } from "../server/broker/browser-authority.ts";
import type { ToolContext } from "../server/core/tools.ts";
import { buildSystemPrompt } from "../server/engine/prompt.ts";
import { browserBridge } from "../plugins/browser/session-bridge.ts";
import { browserChatTyping, changeBrowserChatTyping } from "../server/store/browser-sites.ts";
import { deterministicDisclosureCheck, extractHighSignalTokens } from "../server/disclosure/precheck.ts";
import { _reloadFromDiskForTest, LOCAL_USER, user } from "../server/store/db.ts";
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

function activeBrowser(): BrowserSessionSnapshot {
  return {
    scopeId: "scope_1",
    chatId: "chat_browser_review",
    controllerSessionId: "sess_1",
    mode: "agent",
    modeEpoch: 1,
    docEpoch: 1,
    navigationEpoch: 1,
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
}

describe("Hosted Browser review policy & scheduled lockout", () => {
  it("locks Hosted Browser off in scheduled tasks", () => {
    assert.equal(isScheduledCapabilityLocked("browser"), true);
    assert.equal(scheduledConnectorEnabled(undefined, "browser"), false);
    assert.equal(scheduledConnectorEnabled({ browser: true }, "browser"), false);
  });

  it("resolves a signed URL from this prompt before approval and preserves the route and escaped separators", () => {
    const link = "https://portal.example.test/?loginToken=fixture%2Bopaque%3D#/form?id=demo&messageId=sample";
    const escaped = link.replace("&", "\\&");
    const ctx = fakeCtx({ userPromptUrls: ["http://127.0.0.1/", escaped] });
    const open = browserTools().find(tool => tool.name === "browser_open")!;
    const args = { url: "@prompt:2" };
    assert.deepEqual(open.outboundDisclosure!(args, ctx)?.outgoing, { url: link });
    const review = open.review!(args, ctx);
    assert.equal(review.outcome, "ask");
    if (review.outcome === "ask") assert.ok(JSON.stringify(review.request.fields).includes(link));
    assert.equal(browserAddress(escaped)?.href, link);
    assert.equal(browserAddress("https://portal.example.test\\&invalid.example/"), undefined);
    for (const url of ["@prompt:0", "@prompt:1", "@prompt:3", "@prompt:2#different", "@mail:missing"]) {
      assert.equal(open.review!({ url }, ctx).outcome, "refuse");
    }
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

      const active = activeBrowser();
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

  it("restores exact site grants after restart without repeating disclosure prompts for the approved origin", async () => {
    const { _setBrokerClientForTest } = await import("../server/broker/client.ts");
    const { _reloadFromDiskForTest } = await import("../server/store/db.ts");
    const { changeBrowserSite, savedBrowserOrigins } = await import("../server/store/browser-sites.ts");
    const { applyDisclosureReview } = await import("../server/disclosure/policy.ts");
    const origin = "https://portal.example.test";
    const access = { origin, permission: "access" as const };
    const resources = { origin, permission: "resources" as const };
    const ctx = fakeCtx({ privateDataRead: true });
    const previous = _setBrokerClientForTest({ call: async (method: string) => {
      assert.ok(["browser.rememberOrigin", "browser.updateResources", "browser.revokeOrigin"].includes(method));
      return true;
    } } as import("../server/broker/client.ts").BrokerClient);
    try {
      const first = reviewBrowserOpen({ url: origin }, ctx, undefined);
      assert.equal(first.outcome, "ask");
      const effect = { destination: origin, outgoing: { url: origin + "/" }, card: first.request };
      await changeBrowserSite(LOCAL_USER, access, true);
      _reloadFromDiskForTest();
      assert.deepEqual(savedBrowserOrigins(LOCAL_USER), [origin]);
      assert.deepEqual(savedBrowserOrigins(LOCAL_USER, "resources"), []);
      const saved = reviewBrowserOpen({ url: origin }, ctx, undefined);
      for (const risk of ["uncertain", "medium"] as const) {
        assert.equal(applyDisclosureReview(saved, effect, risk, "en").outcome, "allow");
      }
      assert.equal(applyDisclosureReview(saved, effect, "high", "en").outcome, "ask");
      for (const url of [origin + "/private", origin + "/?key=fixture", origin + "/#/questionnaire"]) {
        const withData = reviewBrowserOpen({ url }, ctx, undefined);
        assert.equal(withData.outcome, "allow");
        assert.equal(applyDisclosureReview(withData, { ...effect, outgoing: { url } }, "uncertain", "en").outcome, "ask");
      }
      for (const url of ["http://portal.example.test", "https://other.portal.example.test"]) {
        assert.equal(reviewBrowserOpen({ url }, ctx, undefined).outcome, "ask");
      }
      await changeBrowserSite(LOCAL_USER, resources, true);
      await changeBrowserSite(LOCAL_USER, access, false);
      _reloadFromDiskForTest();
      assert.deepEqual(savedBrowserOrigins(LOCAL_USER), []);
      assert.deepEqual(savedBrowserOrigins(LOCAL_USER, "resources"), [origin]);
      const savedResourcesOnly = reviewBrowserOpen({ url: origin }, ctx, undefined);
      assert.equal(savedResourcesOnly.outcome, "ask");
      assert.equal(savedResourcesOnly.request.browserSession?.resources, undefined);
      await changeBrowserSite(LOCAL_USER, resources, false);
      _reloadFromDiskForTest();
      assert.deepEqual(savedBrowserOrigins(LOCAL_USER, "resources"), []);
    } finally {
      _setBrokerClientForTest(previous);
    }
  });

  it("keeps private link grants separate from access and checks the resolved URL again after restart", async t => {
    const { changeBrowserSite, browserSiteGrants } = await import("../server/store/browser-sites.ts");
    const { applyDisclosureReview } = await import("../server/disclosure/policy.ts");
    const open = browserTools().find(tool => tool.name === "browser_open")!;
    const origin = "https://portal.example.test";
    const links = { origin, permission: "links" } as const;
    const ctx = fakeCtx({ userPromptUrls: [origin + "/#!/reviews/76152389/90816234"] });
    const review = (url: string, risk: "high" | "medium" | "uncertain", tokens: string[] = []) => {
      const base = reviewBrowserOpen({ url }, ctx, undefined);
      const effect = open.outboundDisclosure!({ url }, ctx)!;
      return applyDisclosureReview(base, effect, risk, "en", undefined, tokens);
    };
    await changeBrowserSite(LOCAL_USER, links, true);
    t.after(() => changeBrowserSite(LOCAL_USER, links, false));
    _reloadFromDiskForTest();
    assert.deepEqual(browserSiteGrants(LOCAL_USER), [links]);
    for (const risk of ["high", "medium", "uncertain"] as const) {
      assert.equal(review("@prompt:1", risk).outcome, "allow");
      assert.equal(review(origin + "/form?ref=fixture-123456", risk).outcome, "allow");
    }
    assert.equal(reviewBrowserOpen({ url: "@prompt:1" }, { ...ctx, scheduled: true }, undefined).outcome, "ask");
    for (const url of [
      origin + "/?%74oken=fixture", origin + "/#access_token=fixture", origin + "/#/form?password=fixture", origin + "/?key=fixture",
      origin + "/#%3C%7Cim_start%7C%3E", origin + "/key/sk-proj-" + "fixture".repeat(4),
      "https://account-123456.example.test/form", "https://x123456y.example.test/form",
    ]) {
      const protectedLink = review(url, "high", ["123456"]);
      assert.equal(protectedLink.outcome, "ask", url);
      assert.ok(protectedLink.request.noAlways && !protectedLink.request.browserSite && !protectedLink.request.browserSession, url);
    }
    await assert.rejects(changeBrowserSite(LOCAL_USER, { ...links, origin: "https://account-123456.example.test" }, true));
    const { settings } = user(LOCAL_USER);
    const previous = settings.webRules;
    t.after(() => { settings.webRules = previous; });
    settings.webRules = [{ target: origin, scope: "site", access: "read", decision: "deny" }];
    assert.equal(review("@prompt:1", "high").outcome, "refuse");
  });

  it("stops a private URL if permission is revoked while the browser starts", async t => {
    const { _setBrokerClientForTest } = await import("../server/broker/client.ts");
    const { changeBrowserSite } = await import("../server/store/browser-sites.ts");
    const snap = activeBrowser();
    const site = { origin: new URL(snap.currentUrl).origin, permission: "links" } as const;
    await changeBrowserSite(LOCAL_USER, site, true);
    const previous = _setBrokerClientForTest({ call: async (method: string) => {
      assert.equal(method, "browser.begin");
      await changeBrowserSite(LOCAL_USER, site, false);
      return snap;
    } } as import("../server/broker/client.ts").BrokerClient);
    t.after(() => { browserBridge.updateSnapshot(null); _setBrokerClientForTest(previous); });
    const open = browserTools().find(tool => tool.name === "browser_open")!;
    await assert.rejects(async () => open.run({ url: snap.currentUrl + "#/reviews/76152389" }, fakeCtx()), /permissions changed/);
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

  it("checks typed content independently of private identifiers already in the address", async t => {
    const snap = activeBrowser();
    const ctx = fakeCtx();
    const id = "fixture_246810";
    snap.currentUrl += "invite?key=" + id + "#/questions";
    const tokens = extractHighSignalTokens("Private invitation " + id);
    const field = makeRef({ tag: "input", role: "textbox" });
    browserBridge.updateSnapshot(snap);
    browserBridge.cacheRefs(snap.scopeId, [field]);
    t.after(() => browserBridge.updateSnapshot(null));
    const type = browserTools().find(tool => tool.name === "browser_type")!;
    const args = { ref: field.ref, text: "Garden tools" };
    const effect = type.outboundDisclosure!(args, ctx)!;
    const assess = (outgoing: unknown) => deterministicDisclosureCheck({ outgoing, intent: "", sources: ["gmail"] }, tokens);
    assert.equal(assess({ ...args, url: snap.currentUrl }), "high");
    assert.equal(effect.destination, snap.approvedOrigins[0]);
    assert.deepEqual(effect.outgoing, { text: args.text });
    assert.equal(assess(effect.outgoing), null);
    assert.equal(assess(type.outboundDisclosure!({ ...args, text: id }, ctx)!.outgoing), "high");
    assert.ok((await type.targetIdentity!(args, ctx)).includes(snap.currentUrl));
    assert.equal(effect.card.browserSite?.permission, "typing", "disclosure-only reviews should offer ordinary typing");
  });

  it("keeps unchanged private URLs out of action results and reports actual navigation", async t => {
    const { _setBrokerClientForTest } = await import("../server/broker/client.ts");
    const snap = activeBrowser();
    snap.currentUrl += "invite?id=fixture_246810";
    const ctx = fakeCtx();
    const tools = browserTools();
    let url = snap.currentUrl;
    const previous = _setBrokerClientForTest({ call: async (method: string) => {
      if (method === "browser.action") return { url, docEpoch: snap.docEpoch };
      if (method === "browser.current") return { ...snap, currentUrl: url };
      throw new Error("Unexpected call " + method);
    } } as import("../server/broker/client.ts").BrokerClient);
    browserBridge.updateSnapshot(snap);
    t.after(() => {
      browserBridge.updateSnapshot(null);
      _setBrokerClientForTest(previous);
    });
    const click = tools.find(tool => tool.name === "browser_click")!;
    for (const [name, args] of [
      ["browser_click", { ref: "@e1" }], ["browser_type", { ref: "@e2", text: "blue" }],
      ["browser_pointer", { action: "click", x: 42, y: 15 }], ["browser_press", { key: "Enter" }],
      ["browser_select", { ref: "@e3", values: ["blue"] }],
    ] as const) {
      const result = await tools.find(tool => tool.name === name)!.run(args, ctx);
      assert.doesNotMatch(result.text, /fixture_246810/, name);
    }
    url = "https://portal.example.test/next";
    assert.ok((await click.run({ ref: "@e1" }, ctx)).text.includes(url));
  });

  it("matches permanent browser choices to the tool, exact origin and approval kind", () => {
    const card = { app: "browser" as const, kind: "send", tool: "browser_pointer",
      multipleDestinations: false, verifiedRead: false, hasReusableTarget: true };
    const site = { origin: "https://portal.example.test", permission: "actions" } as const;
    const offer = { kind: "browser-site", site } as const;
    assert.ok(resolveCardConsent(offer, undefined, card)?.canAlways);
    for (const tool of ["browser_open", "browser_press", "browser_upload", "browser_select", "browser_snapshot", "browser_future"]) {
      assert.equal(resolveCardConsent(offer, undefined, { ...card, tool }), undefined);
    }
    for (const permission of ["access", "links", "resources", "typing"] as const) {
      assert.equal(resolveCardConsent({ ...offer, site: { ...site, permission } }, undefined, card), undefined);
    }
    const linkOffer = { ...offer, site: { ...site, permission: "links" as const } };
    const opening = { ...card, tool: "browser_open" };
    assert.ok(resolveCardConsent(linkOffer, undefined, opening)?.canAlways);
    assert.equal(resolveCardConsent(linkOffer, undefined, { ...opening, multipleDestinations: true }), undefined);
    for (const origin of [site.origin + "/path", "file:///tmp/form", "https://user@portal.example.test"]) {
      assert.equal(resolveCardConsent({ ...offer, site: { ...site, origin } }, undefined, card), undefined);
    }
    assert.equal(resolveCardConsent(offer, undefined, { ...card, app: "web" }), undefined);
    assert.equal(resolveCardConsent(offer, undefined, { ...card, kind: "delete" }), undefined);
    assert.equal(resolveCardConsent(undefined, "browser-upload", { ...card, hasReusableTarget: false }), undefined);
  });

  it("explains ordinary submits and cross-site fields consistently with the offered choices", () => {
    const snap = activeBrowser();
    const ctx = fakeCtx();
    const submit = makeRef({ name: "Submit", isSubmit: true });
    const click = reviewBrowserClick({ ref: submit.ref }, ctx, submit, snap.currentUrl, snap);
    assert.equal(click.outcome, "ask");
    assert.equal(click.request.browserSite?.permission, "actions");
    assert.match(JSON.stringify(click.request.fields), /submits a form/);
    const destination = "https://other.example.test";
    const external = makeRef({ tag: "input", role: "textbox", formActionOrigin: destination });
    for (const field of [external, submit]) {
      const type = reviewBrowserType({ ref: field.ref, text: "hello", pressEnter: true }, ctx, field,
        snap.currentUrl, { ...snap, sessionActions: true });
      assert.equal(type.outcome, "ask");
      assert.ok(type.request.noAlways && !type.request.browserSession && !type.request.browserSite);
      if (field === external) assert.ok(type.request.fields?.some(item => item.value === destination));
    }
  });

  it("limits saved actions to an approved exact origin under active supervision", async t => {
    const { changeBrowserSite } = await import("../server/store/browser-sites.ts");
    const snap = activeBrowser();
    const ctx = fakeCtx({ privateDataRead: true });
    const site = { origin: new URL(snap.currentUrl).origin, permission: "actions" } as const;
    await changeBrowserSite(LOCAL_USER, site, true);
    t.after(() => changeBrowserSite(LOCAL_USER, site, false));
    _reloadFromDiskForTest();
    const click = (page: BrowserSessionSnapshot, context = ctx, name = "Continue") =>
      reviewBrowserClick({ ref: "@e1" }, context, makeRef({ name, isSubmit: true }), page.currentUrl, page);
    assert.equal(click(snap).outcome, "allow");
    assert.equal(reviewBrowserOpen({ url: snap.currentUrl }, ctx, undefined).outcome, "ask");
    assert.equal(click(snap, { ...ctx, scheduled: true }).outcome, "ask");
    for (const page of [
      { ...snap, chatId: "elsewhere" }, { ...snap, approvedOrigins: [] },
      { ...snap, mode: "paused" as const }, { ...snap, mode: "takeover" as const },
    ]) {
      const result = click(page);
      assert.equal(result.outcome, "ask");
      assert.ok(!result.request.browserSite && !result.request.browserSession);
    }
    for (const url of ["http://portal.example.test/", "https://other.portal.example.test/"]) {
      assert.equal(click({ ...snap, currentUrl: url, approvedOrigins: [new URL(url).origin] }).outcome, "ask");
    }
    for (const label of ["Buy", "Submit payment", "Send response", "Delete", "Publish"]) {
      const result = click(snap, ctx, label);
      assert.equal(result.outcome, "ask");
      assert.ok(result.request.noAlways && !result.request.browserSession && !result.request.browserSite);
    }
    const shortcut = reviewBrowserPress({ key: "Ctrl+Enter" }, ctx, snap.currentUrl, snap);
    assert.equal(shortcut.outcome, "ask");
    assert.ok(shortcut.request.noAlways && !shortcut.request.browserSite);
  });

  it("persists ordinary typing across browsers on approved sites for only the selected chat", t => {
    const ctx = fakeCtx({ privateDataRead: true });
    const snap = activeBrowser();
    const chat: Chat = { id: ctx.chatId, title: "Test form", projectId: null, createdAt: 1, updatedAt: 1, model: null,
      pinned: false, memoryPaused: false, running: false, waiting: null, preview: "" };
    user(LOCAL_USER).chats.push(chat);
    t.after(() => {
      const chats = user(LOCAL_USER).chats;
      chats.splice(chats.findIndex(c => c.id === ctx.chatId), 1);
    });
    const field = makeRef({ tag: "textarea", role: "textbox" });
    const args = { ref: field.ref, text: "First line\nSecond line" };
    const review = (page: BrowserSessionSnapshot, context = ctx) => reviewBrowserType(args, context, field, page.currentUrl, page);
    assert.equal(review(snap).outcome, "ask");
    changeBrowserChatTyping(LOCAL_USER, ctx.chatId, true);
    _reloadFromDiskForTest();
    const reopened = { ...snap, scopeId: "scope_reopened", currentUrl: "https://forms.example.test/a",
      approvedOrigins: ["https://forms.example.test"] };
    assert.deepEqual(review(reopened), { outcome: "allow", browserTypingGranted: true });
    assert.equal(review({ ...snap, mode: "paused" }).outcome, "ask");
    assert.equal(review({ ...snap, approvedOrigins: [] }).outcome, "ask");
    assert.equal(review({ ...snap, chatId: "elsewhere" }, { ...ctx, chatId: "elsewhere" }).outcome, "ask");
    assert.equal(review(snap, { ...ctx, scheduled: true }).outcome, "ask");
    assert.equal(reviewBrowserType(args, ctx, { ...field, isPassword: true }, snap.currentUrl, snap).outcome, "refuse");
    assert.equal(reviewBrowserType(args, ctx, { ...field, formActionOrigin: "https://other.example.test" }, snap.currentUrl, snap).outcome, "ask");
    assert.equal(reviewBrowserType({ ...args, pressEnter: true }, ctx, field, snap.currentUrl, snap).outcome, "ask");
    assert.equal(reviewBrowserPress({ key: "Enter" }, ctx, snap.currentUrl, snap).outcome, "ask");
    assert.equal(reviewBrowserOpen({ url: "https://new.example.test" }, ctx, snap).outcome, "ask");
    changeBrowserChatTyping(LOCAL_USER, ctx.chatId, false);
    _reloadFromDiskForTest();
    assert.equal(review(reopened).outcome, "ask");
    assert.throws(() => changeBrowserChatTyping(LOCAL_USER, "deleted", true), /unavailable/);
  });

  it("invalidates pending reviews and queued typing when the field or chat permission changes", async t => {
    const { RunSession } = await import("../server/engine/session.ts");
    const { _setBrokerClientForTest } = await import("../server/broker/client.ts");
    registerBuiltInPlugins();
    const snap = activeBrowser();
    const field = makeRef({ tag: "input", role: "textbox" });
    const state = user(LOCAL_USER);
    const previous = state.enabledExtensions.browser;
    state.enabledExtensions.browser = true;
    const chat: Chat = { id: snap.chatId, title: "Test typing", projectId: null, createdAt: 1, updatedAt: 1,
      model: null, pinned: false, memoryPaused: false, running: false, waiting: null, preview: "" };
    state.chats.push(chat);
    const before = _setBrokerClientForTest({ call: async (method: string) => {
      if (method === "disclosure.assess") return "uncertain";
      throw new Error("Unexpected dispatch " + method);
    } } as import("../server/broker/client.ts").BrokerClient);
    const run = new RunSession(LOCAL_USER, chat, { provider: "openai", id: "gpt-5", name: "GPT-5" }, browserTools());
    t.after(() => {
      run.stop();
      browserBridge.updateSnapshot(null);
      _setBrokerClientForTest(before);
      state.chats.splice(state.chats.indexOf(chat), 1);
      if (previous === undefined) delete state.enabledExtensions.browser;
      else state.enabledExtensions.browser = previous;
    });
    browserBridge.updateSnapshot(snap);
    browserBridge.cacheRefs(snap.scopeId, [field]);
    const args = { ref: field.ref, text: "Peas" };
    async function decide(id: string, changeField: boolean) {
      const result = run.gate(id, "browser_type", args, AbortSignal.timeout(4000));
      await new Promise(resolve => setImmediate(resolve));
      const card = run.current.parts?.find(p => p.type === "approval" && p.status === "pending");
      assert.ok(card?.type === "approval" && card.browserChatTyping);
      if (changeField) browserBridge.cacheRefs(snap.scopeId, [{ ...field, name: "Replacement field" }]);
      const decision = { decision: "approve" as const, partId: card.id, browserChatTyping: true as const };
      assert.equal(run.decide(decision), false, "an omitted source cannot grant chat typing");
      assert.ok(run.decide({ ...decision, via: "click" }));
      return { card, outcome: await result };
    }
    assert.match((await decide("stale", true)).outcome ?? "", /changed/);
    assert.equal(browserChatTyping(LOCAL_USER, chat.id).allowed, false);
    const accepted = await decide("review", false);
    assert.equal(accepted.outcome, null);
    assert.equal(accepted.card.savedBrowserChatTyping, true);
    assert.equal(accepted.card.savedConsent, false);
    assert.equal(browserChatTyping(LOCAL_USER, chat.id).allowed, true);
    assert.equal(await run.gate("queued", "browser_type", args, AbortSignal.timeout(4000)), null);
    changeBrowserChatTyping(LOCAL_USER, chat.id, false);
    changeBrowserChatTyping(LOCAL_USER, chat.id, true);
    const blocked = await run.execute("queued", "browser_type", args);
    assert.ok(blocked.isError);
    assert.match(blocked.text, /permission or account changed/);
    changeBrowserChatTyping(LOCAL_USER, chat.id, false);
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
        "browser_pointer",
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

  it("gates browser_pointer coordinate and ref-drag inputs with viewport bounds, ref checks, and session offers", () => {
    const ctx = fakeCtx();
    const url = "https://portal.example.test/availability";
    const snap = { ...activeBrowser(), currentUrl: url, approvedOrigins: ["https://portal.example.test"] };
    const refs = new Map([
      ["@e1", makeRef({ ref: "@e1", name: "9:00 AM" })],
      ["@e2", makeRef({ ref: "@e2", name: "10:00 AM" })],
      ["@e3", makeRef({ ref: "@e3", name: "Password", isPassword: true })],
      ["@e4", makeRef({ ref: "@e4", name: "Delete slot" })],
      ["@e5", makeRef({ ref: "@e5", name: "External", href: "https://other.example.test/" })],
    ]);
    const getRef = (ref: string) => refs.get(ref);

    // Invalid action, bounds, mixed ref+coords, and sensitive drag refs are refused.
    assert.equal(reviewBrowserPointer({ action: "hover", x: 10, y: 10 }, ctx, url, snap, getRef).outcome, "refuse");
    assert.equal(reviewBrowserPointer({ action: "click", x: -1, y: 10 }, ctx, url, snap, getRef).outcome, "refuse");
    assert.equal(reviewBrowserPointer({ action: "click", x: 1280, y: 10 }, ctx, url, snap, getRef).outcome, "refuse");
    assert.equal(reviewBrowserPointer({ action: "click", fromRef: "@e1" }, ctx, url, snap, getRef).outcome, "refuse");
    assert.equal(reviewBrowserPointer({ action: "drag", x: 10, y: 10 }, ctx, url, snap, getRef).outcome, "refuse");
    assert.equal(reviewBrowserPointer({ action: "drag", fromRef: "@e1", toRef: "@e2", x: 10, y: 10 }, ctx, url, snap, getRef).outcome, "refuse");
    assert.equal(reviewBrowserPointer({ action: "drag", fromRef: "@e1", toRef: "@e3" }, ctx, url, snap, getRef).outcome, "refuse");
    assert.equal(reviewBrowserPointer({ action: "drag", fromRef: "@e1", toRef: "@e4" }, ctx, url, snap, getRef).outcome, "refuse");
    assert.equal(reviewBrowserPointer({ action: "drag", fromRef: "@e1", toRef: "@e5" }, ctx, url, snap, getRef).outcome, "refuse");
    assert.equal(reviewBrowserPointer({ action: "drag", x: 10, y: 10, toX: 20, toY: 20, steps: 99 }, ctx, url, snap, getRef).outcome, "refuse");

    // Valid coordinate drag and ref drag ask for approval (with session offer) before session actions are granted.
    const askDrag = reviewBrowserPointer({ action: "drag", x: 400, y: 200, toX: 400, toY: 320 }, ctx, url, snap, getRef);
    assert.equal(askDrag.outcome, "ask");
    if (askDrag.outcome === "ask") {
      assert.deepEqual(askDrag.request.browserSite, { origin: "https://portal.example.test", permission: "actions" });
      assert.equal(askDrag.request.oneTimeReason, undefined);
      assert.equal(askDrag.request.browserSession?.actions, true);
    }
    const askRefDrag = reviewBrowserPointer({ action: "drag", fromRef: "@e1", toRef: "@e2" }, ctx, url, snap, getRef);
    assert.equal(askRefDrag.outcome, "ask");
    assert.deepEqual(askRefDrag.request.browserSite, askDrag.request.browserSite);
    assert.deepEqual(askRefDrag.request.browserSession, askDrag.request.browserSession);

    // Once sessionActions is enabled on the approved origin, routine pointer gestures are allowed (still hit-tested in broker).
    const sessionSnap = { ...activeBrowser(), currentUrl: url, approvedOrigins: ["https://portal.example.test"], sessionActions: true };
    assert.deepEqual(reviewBrowserPointer({ action: "click", x: 400, y: 200 }, ctx, url, sessionSnap, getRef), { outcome: "allow", browserSessionGranted: true });
    assert.deepEqual(reviewBrowserPointer({ action: "drag", x: 400, y: 200, toX: 400, toY: 320 }, ctx, url, sessionSnap, getRef), { outcome: "allow", browserSessionGranted: true });
    assert.deepEqual(reviewBrowserPointer({ action: "drag", fromRef: "@e1", toRef: "@e2" }, ctx, url, sessionSnap, getRef), { outcome: "allow", browserSessionGranted: true });
  });
});
