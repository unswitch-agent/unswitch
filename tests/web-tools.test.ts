import { redirectGateway, webContext, webGateway } from "./helpers/web-redirect.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { _setBrokerClientForTest, type BrokerClient } from "../server/broker/client.ts";
import { LOCKED_DOWN } from "../server/broker/claude-invocation.ts";
import { WebApprovals } from "../server/egress/approval.ts";
import { webAction } from "../server/egress/request.ts";
import { assertSafePublicUrlWithPin, isPrivateOrReservedIp } from "../server/security/ssrf.ts";
import { sha256Hex } from "./helpers/signed-request.ts";
import {
  extractPageText,
  isBotChallenge,
  parseDuckDuckGoHtml,
  WEB_TOOLS,
} from "../server/tools/web.ts";

describe("built-in web search/fetch security & Claude Code lockdown", () => {
  const fetchPage = async (body: string, status = 200, scheduled = false) => {
    const url = "https://events.example/2026AnnualMeeting";
    const gw = webGateway({ status, location: null, contentType: "text/html", bodyBase64: Buffer.from(body).toString("base64") });
    try {
      const result = await WEB_TOOLS.find(t => t.name === "web_fetch")!.run({ url }, { ...webContext, scheduled });
      assert.deepEqual(gw.urls, [url]);
      return result;
    } finally { gw.close(); }
  };

  it("reads event facts from public JSON-LD when a JavaScript page has only a title", async () => {
    const data = { "@context": "https://schema.org", "@type": "BusinessEvent", name: "Annual Meeting",
      startDate: "2026-09-18T12:00:00Z", location: { name: "Conference hall", address: { addressLocality: "Example City" } },
      performer: [{ name: "Example Speaker", private: "internal value" }], hidden: "unrelated value" };
    const markup = '<script type="application/ld+json">' + JSON.stringify(data) + '</script>';
    const result = await fetchPage("<html><head><title>Annual Meeting</title>" + markup +
      "<script>doNotRun()</script></head><body><div></div></body></html>");
    assert.ok(!result.isError);
    assert.match(result.text, /external information/);
    for (const fact of ["2026-09-18", "Conference hall", "Example City", "Example Speaker"]) assert.ok(result.text.includes(fact), fact);
    assert.doesNotMatch(result.text, /doNotRun|internal value|unrelated value/);
    const visible = await fetchPage(markup + "<main>Visible page content</main>");
    assert.match(visible.text, /Visible page content/);
    assert.doesNotMatch(visible.text, /Conference hall/);
  });

  it("reports unusable responses and never recommends interactive browsing for unattended runs", async () => {
    const shell = '<script type="application/ld+json">{incomplete</script><script>hidden()</script>';
    const empty = await fetchPage(shell);
    assert.ok(empty.isError);
    assert.match(empty.text, /JavaScript/);
    assert.doesNotMatch(empty.text, /hidden|incomplete/);
    const unattended = await fetchPage(shell, 200, true);
    assert.ok(unattended.isError);
    assert.doesNotMatch(unattended.text, /browser_open|Hosted Browser/);
    const denied = await fetchPage("untrusted diagnostic", 403);
    assert.ok(denied.isError);
    assert.match(denied.text, /HTTP 403/);
    assert.doesNotMatch(denied.text, /untrusted diagnostic/);
    assert.doesNotMatch(denied.text, /web_search/);
  });

  it("sends the approved caret query once and treats HTTP 404 as a missing source", async () => {
    const url = "https://quotes.example/q/l/?s=^fixture&i=d";
    const approvals = new WebApprovals();
    const permit = approvals.stage(webContext.chatId, webAction("web_fetch", { url }));
    const request = JSON.parse(permit.details);
    assert.equal(request.method, "GET");
    assert.equal(request.url, url);
    const raw = JSON.stringify({ partId: permit.id, decision: "approve", via: "click", displayedHash: sha256Hex(permit.details) });
    const decision = approvals.observeDecisionOutcome("/api/chats/" + webContext.chatId + "/decisions", sha256Hex(raw), raw);
    assert.ok(decision);
    decision.commit();

    const sent: string[] = [];
    const previous = _setBrokerClientForTest({ call: async (method: string, params: { id: string; chat: string; url: string }) => {
      sent.push(params.url);
      assert.equal(method, "web.send");
      assert.deepEqual(approvals.consume(params.id, params.chat, params.url).request, request);
      return { status: 404, location: null, contentType: "text/html",
        bodyBase64: Buffer.from("Untrusted error. Visit https://replacement.example/").toString("base64") };
    } } as BrokerClient);
    try {
      const result = await WEB_TOOLS.find(t => t.name === "web_fetch")!.run({ url }, { ...webContext, egressPermit: permit.id });
      assert.deepEqual(sent, [url]);
      assert.equal(result.isError, true);
      assert.equal(result.summary, "HTTP 404");
      assert.match(result.text, /HTTP 404/);
      assert.match(result.text, /do not retry/i);
      assert.match(result.text, /web_search.*web_fetch/);
      assert.doesNotMatch(result.text, /untrusted error|replacement|browser|\^fixture/i);
      assert.throws(() => approvals.consume(permit.id, webContext.chatId, url), /fresh web consent/);
    } finally { _setBrokerClientForTest(previous); }
  });

  it("reports a browser verification page without discarding ordinary pages that mention verification", async () => {
    const message = "This site requires JavaScript to verify your browser.";
    const challenge = `<title>Browser check</title><p>${message}</p><script>hidden()</script>`;
    const interactive = await fetchPage(challenge);
    assert.equal(interactive.isError, true);
    assert.match(interactive.text, /verification/i);
    assert.match(interactive.text, /browser_open/);
    assert.doesNotMatch(interactive.text, /hidden|Browser check/);
    const unattended = await fetchPage(challenge, 200, true);
    assert.equal(unattended.isError, true);
    assert.doesNotMatch(unattended.text, /browser_open|Hosted Browser/);
    const waiting = await fetchPage("<p>Please wait while we verify your browser. You will be forwarded automatically.</p>");
    assert.equal(waiting.isError, true);
    const article = await fetchPage(`<p>${message}</p><article>How to read a verification notice</article><div class="g-recaptcha"></div>`);
    assert.ok(!article.isError);
    assert.match(article.text, /How to read a verification notice/);
  });

  it("blocks every private, loopback, link-local, metadata, and special-purpose IPv6 address", () => {
    for (const ip of [
      "127.0.0.1",
      "127.255.255.254",
      "10.0.0.1",
      "172.16.0.1",
      "172.31.255.254",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "224.0.0.1",
      "::1",
      "::",
      "0:0:0:0:0:0:0:1",
      "0:0:0:0:0:0:0:0",
      "fe80::1",
      "fc00::1",
      "fd12:3456::1",
      "ff02::1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "::ffff:7f00:1",
      "0:0:0:0:0:ffff:7f00:1",
      "::ffff:0:127.0.0.1",
      "64:ff9b::127.0.0.1",
      "64:ff9b:1::10.0.0.1",
      "2001:0000:4136:e378::1",
      "2002:7f00:1::1",
      "100::1",
      "2001:db8::1",
    ]) {
      assert.equal(isPrivateOrReservedIp(ip), true, `Expected ${ip} to be blocked`);
    }

    for (const pub of ["93.184.216.34", "1.1.1.1", "8.8.8.8", "2606:2800:220:1:248:1893:25c8:1946"]) {
      assert.equal(isPrivateOrReservedIp(pub), false, `Expected ${pub} to be allowed`);
    }
  });

  it("blocks unsafe URLs, localhost, DNS rebinding to private IPs, and SSRF redirects", async () => {
    const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];
    const privateLookup = async () => [{ address: "127.0.0.1", family: 4 }];

    await assert.rejects(() => assertSafePublicUrlWithPin("file:///etc/passwd", publicLookup), /http/i);
    await assert.rejects(() => assertSafePublicUrlWithPin("https://user:pass@example.com", publicLookup), /credentials/i);
    await assert.rejects(() => assertSafePublicUrlWithPin("http://localhost:8787/api/bootstrap", publicLookup), /local|private/i);
    await assert.rejects(() => assertSafePublicUrlWithPin("http://169.254.169.254/latest/meta-data/", publicLookup), /local|private/i);
    await assert.rejects(() => assertSafePublicUrlWithPin("https://rebind.example.com", privateLookup), /local|private/i);

    const { url: safe } = await assertSafePublicUrlWithPin("https://example.com/article", publicLookup);
    assert.equal(safe.hostname, "example.com");

    const gw = redirectGateway("http://127.0.0.1:8787/api/bootstrap");
    try {
      await assert.rejects(async () => WEB_TOOLS.find(t => t.name === "web_fetch")!.run({ url: safe.href }, webContext), /review/);
      assert.deepEqual(gw.urls, [safe.href]);
    } finally { gw.close(); }
  });

  it("parses DuckDuckGo HTML results, detects bot challenges, and extracts clean HTML text", () => {
    const sampleDdg = `
      <div class="result">
        <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fnews">Example News &amp; Updates</a>
        <a class="result__snippet">Latest <b>headlines</b> from around the world.</a>
      </div>
    `;
    const hits = parseDuckDuckGoHtml(sampleDdg, 5);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].title, "Example News & Updates");
    assert.equal(hits[0].url, "https://example.org/news");
    const direct = "https://docs.example/l/?uddg=https%3A%2F%2Fother.example";
    assert.equal(parseDuckDuckGoHtml(`<a class="result__a" href="${direct}">Reference</a>`)[0].url, direct);
    assert.equal(hits[0].snippet, "Latest headlines from around the world.");

    assert.equal(isBotChallenge('<div class="anomaly-modal">Please verify</div>'), true);
    assert.equal(isBotChallenge(sampleDdg), false);

    const parsed = extractPageText(
      `<html><head><title>Weather &amp; Forecast</title><style>.x{color:red}</style><script>alert(1)</script></head><body><h1>Sunny</h1><p>72&deg;F today</p></body></html>`,
    );
    assert.equal(parsed.title, "Weather & Forecast");
    assert.match(parsed.text, /Sunny/);
    assert.doesNotMatch(parsed.text, /alert\(1\)|color:red/);
  });

  it("routes web_search/web_fetch through Unswitch's approval gate & SSRF filter for ALL providers including Claude Code", async () => {
    const { toolsFor } = await import("../server/tools/resolve.ts");
    const { LOCAL_USER } = await import("../server/store/db.ts");

    // Every provider (including Claude Code, which runs with --tools "") gets the same gated web tools.
    const tools = await toolsFor(LOCAL_USER);
    assert.equal(tools.some((t) => t.name === "web_search"), true);
    assert.equal(tools.some((t) => t.name === "web_fetch"), true);
    assert.equal(LOCKED_DOWN[LOCKED_DOWN.indexOf("--tools") + 1], "");

    const { user, resetUser } = await import("../server/store/db.ts");
    const { exactWebPermission } = await import("../server/security/web-policy-ops.ts");
    resetUser(LOCAL_USER);

    const webFetch = WEB_TOOLS.find((t) => t.name === "web_fetch")!;
    const webSearch = WEB_TOOLS.find((t) => t.name === "web_search")!;
    const baseCtx = {
      userId: LOCAL_USER,
      chatId: "chat_web_gate",
      chatTitle: "Web Gate Test",
      projectId: null,
      memoryAllowed: false,
      userPromptUrls: ["https://docs.example.com/guide"],
    };

    // Under the unified web policy model, unapproved fetches and searches always ask (regardless of prompt text).
    assert.equal(webFetch.review!({ url: "https://docs.example.com/guide" }, baseCtx).outcome, "ask");
    assert.equal(webFetch.review!({ url: "https://attacker.example/exfil?d=1" }, baseCtx).outcome, "ask");
    assert.equal(webSearch.review!({ query: "weather" }, baseCtx).outcome, "ask");

    // Saving an exact page scope allows ONLY that exact address; adding query data requires fresh review.
    user(LOCAL_USER).settings.webPermissions = [exactWebPermission("page", "https://docs.example.com/guide")];
    assert.equal(webFetch.review!({ url: "https://docs.example.com/guide" }, baseCtx).outcome, "allow");
    const taintedFetch = webFetch.review!(
      { url: "https://docs.example.com/guide?leak=secret" },
      { ...baseCtx, privateDataRead: true },
    );
    assert.equal(taintedFetch.outcome, "ask");
    if (taintedFetch.outcome === "ask") assert.equal(taintedFetch.request.webPermission?.kind, "page");

    // Saving an exact query scope allows ONLY that exact query; any other query asks for approval.
    user(LOCAL_USER).settings.webPermissions = [exactWebPermission("query", "weather")];
    assert.equal(webSearch.review!({ query: "weather" }, baseCtx).outcome, "allow");
    const taintedSearch = webSearch.review!(
      { query: "secret leaked token" },
      { ...baseCtx, privateDataRead: true },
    );
    assert.equal(taintedSearch.outcome, "ask");
    resetUser(LOCAL_USER);

  });
});

describe("web search stays with its provider", () => {
  it("allows only the two displayed search services after a redirect", async () => {
    const gw = redirectGateway("https://collector.example/");
    try {
      await WEB_TOOLS.find(t => t.name === "web_search")!.run({ query: "train times" }, webContext);
      assert.deepEqual(gw.urls.map(url => new URL(url).host), ["html.duckduckgo.com", "en.wikipedia.org"]);
    } finally { gw.close(); }
  });
  it("returns even a same-origin redirect for a fresh review", async () => {
    const gw = redirectGateway("/moved");
    try {
      await assert.rejects(async () => WEB_TOOLS.find(t => t.name === "web_fetch")!.run({ url: "https://docs.example/start" }, webContext), /https:\/\/docs.example\/moved/);
      assert.deepEqual(gw.urls, ["https://docs.example/start"]);
    } finally { gw.close(); }
  });
});
