import { redirectGateway, webContext } from "./helpers/web-redirect.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LOCKED_DOWN } from "../server/broker/claude-invocation.ts";
import { assertSafePublicUrlWithPin, isPrivateOrReservedIp } from "../server/security/ssrf.ts";
import {
  extractPageText,
  isBotChallenge,
  parseDuckDuckGoHtml,
  WEB_TOOLS,
} from "../server/tools/web.ts";

describe("built-in web search/fetch security & Claude Code lockdown", () => {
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
    const { exactWebPermission } = await import("../server/store/web-permissions.ts");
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
