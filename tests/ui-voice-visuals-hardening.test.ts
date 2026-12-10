import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it } from "node:test";
import { DesktopSessionManager } from "../plugins/fastforward/core/agent-desktop.ts";
import { buildVisualExportBundle } from "../plugins/visuals/exportBundle.ts";
import { validateVisualSpec } from "../plugins/visuals/validate.ts";
import { SUPPORTED_LOCALES, type Locale } from "../shared/brand.ts";
import { interpolate } from "../shared/i18n.ts";
import type { ApprovalPart } from "../shared/types.ts";
import { Markdown } from "../src/features/chat/Markdown.tsx";
import { approvalPrompt, approvalSpec, spokenDecision } from "../src/features/voice/voiceApproval.ts";
import { isOutsideLink } from "../src/lib/outside-link.ts";
import { safeExternalUrl } from "../src/lib/safeUrl.ts";
import { en } from "../src/locales/en.ts";
import { ptBR } from "../src/locales/pt-BR.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

const LOCALES: Record<Locale, Record<keyof typeof en, string>> = {
  en,
  "pt-BR": ptBR,
};

describe("Harness 5: Approval vocabulary, link/Markdown XSS, Visuals export escaping & Desktop brokerVerifiesTargets", () => {
  it("F291: exhaustive approvalSpec branch matrix covers memory, desktop, model-provider, web trust-target & scoped cards in en and pt-BR", () => {
    const longTarget = "/Users/private/Documents/very-long-sensitive-folder-name-with-personal-secrets-and-ids-1234567890";
    const matrix: [string, Partial<ApprovalPart>][] = [
      ["desktop-receiver", { reason: "desktop-receiver", app: "desktop", kind: "read" }],
      ["desktop-inference", { reason: "desktop-inference", app: "desktop", kind: "send" }],
      ["desktop-inference-hybrid", { reason: "desktop-inference", app: "desktop", kind: "send", previews: [{ id: "kf-1", label: "Screen 1", mimeType: "image/jpeg", data: "/9j/4AAQ" }] }],
      ["model-provider", { app: "model-provider", kind: "send" }],
      ["memory-write", { app: "memory", kind: "write" }],
      ["memory-delete", { app: "memory", kind: "delete" }],
      ["schedules-write", { app: "schedules", kind: "write" }],
      ["schedules-delete", { app: "schedules", kind: "delete" }],
      ["local-files-write", { app: "local-files", kind: "write" }],
      ["notes-write", { app: "notes", kind: "write" }],
      ["gmail-write", { app: "gmail", kind: "write" }],
      ["gmail-delete", { app: "gmail", kind: "delete" }],
      ["gmail-send", { app: "gmail", kind: "send" }],
      ["drive-share", { app: "google-drive", kind: "share" }],
      ["calendar-invite", { app: "google-calendar", kind: "invite" }],
      ["read-once", { app: "gmail", kind: "read" }],
      ["read-chat", { app: "gmail", kind: "read", readDuration: "chat" }],
      ["read-disclosure-single", { app: "gmail", kind: "read", reason: "read-disclosure" }],
      ["read-disclosure-batch", { app: "gmail", kind: "read", reason: "read-disclosure", actionCount: 3 }],
      ["unverified-tool", { app: "mcp", kind: "write", reason: "unverified-tool" }],
      ["multi-batch", { app: "gmail", kind: "send", actionCount: 4 }],
      ["web-query", { app: "web", kind: "read", webPermission: { kind: "query", value: "private-query" } }],
      ["web-domain", { app: "web", kind: "read", webPermission: { kind: "domain", value: "https://private.example" } }],
      ["web-disclosure-trust-search", { app: "web", kind: "read", disclosureTrustTarget: { kind: "web", connector: "web_search", label: "Web search" } }],
      ["web-disclosure-trust-fetch", { app: "web", kind: "read", disclosureTrustTarget: { kind: "web", connector: "web_fetch", label: "Web fetch" } }],
      [
        "actionScopes-long-target",
        {
          app: "onedrive",
          kind: "share",
          actionScopes: [{ effect: "publicViewLink", target: longTarget, spokenTarget: longTarget }],
        },
      ],
      [
        "sensitiveScopes-untrusted-raw-target",
        {
          app: "google-calendar",
          kind: "share",
          sensitiveScopes: [{ effect: "calendarPublish", target: "private-calendar-secret-id" }],
        },
      ],
      [
        "sensitiveScopes-trusted-short-spokenTarget",
        {
          app: "google-calendar",
          kind: "share",
          sensitiveScopes: [{ effect: "calendarPublish", target: "opaque-id-999", spokenTarget: "Team Calendar" }],
        },
      ],
    ];

    for (const { code: locale } of SUPPORTED_LOCALES) {
      const strings = LOCALES[locale];
      const tr = (key: keyof typeof en, vars?: Record<string, string | number>) => interpolate(strings[key], vars);

      for (const [label, variant] of matrix) {
        const part: ApprovalPart = {
          type: "approval",
          id: `part_${label}`,
          status: "pending",
          kind: variant.kind ?? "write",
          app: variant.app ?? "gmail",
          title: "CANARY_TITLE_SECRET",
          account: "canary-account@example.com",
          fields: [{ label: "Recipient", value: "canary-recipient@example.com" }],
          body: "CANARY_BODY_SECRET",
          details: JSON.stringify({ secret: "CANARY_DETAILS_SECRET" }),
          ...variant,
        };
        const spec = approvalSpec(part);
        const prompt = approvalPrompt(part, tr, locale);

        // Single-word voice vocabulary and recognition parity.
        for (const word of [prompt.approve, prompt.deny, prompt.action]) {
          assert.match(word, /^\p{L}+$/u, `${locale}/${label}: voice word "${word}" must be single-word`);
        }
        assert.equal(spokenDecision(prompt.approve, prompt), "approve", `${locale}/${label}`);
        assert.equal(spokenDecision(prompt.deny, prompt), "deny", `${locale}/${label}`);
        assert.equal(spokenDecision(prompt.action, prompt), "approve", `${locale}/${label}`);
        assert.equal(spokenDecision(strings["common.cancel"], prompt), undefined, `${locale}/${label}: unoffered Cancel must be ignored`);

        // Speech privacy: no private fields, raw model targets, long paths, or template placeholders leak into speech.
        assert.doesNotMatch(prompt.speech, /canary|opaque-id-999|private-calendar-secret-id|very-long-sensitive|[{}]/i, `${locale}/${label}`);
        assert.ok(prompt.speech.length < 180, `${locale}/${label}: speech prompt too long (${prompt.speech.length})`);

        // Whenever the chat button label itself resolves to a single word, it must agree with the voice action word.
        const chatYes = tr(spec.chatYesKey);
        if (/^\p{L}+$/u.test(chatYes.trim())) {
          assert.equal(
            chatYes.trim().toLowerCase(),
            prompt.action.toLowerCase(),
            `${locale}/${label}: single-word chat button "${chatYes}" must agree with voice verb "${prompt.action}"`,
          );
        }
      }
    }
  });

  it("F93: isOutsideLink, safeExternalUrl, and Markdown.tsx reject loopback/userinfo/javascript/data URLs, raw HTML, external images, and relative links", () => {
    // 1. isOutsideLink matrix.
    for (const bad of [
      undefined,
      "",
      "https://localhost/api/reset",
      "https://localhost:8787/",
      "https://127.0.0.1/secret",
      "https://[::1]/secret",
      "https://user@example.com/path",
      "https://user:pass@example.com/path",
      "http://example.com/plain",
      "http://127.0.0.1:8787/api",
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "/api/reset",
      "settings",
    ]) {
      assert.equal(isOutsideLink(bad), false, `isOutsideLink(${JSON.stringify(bad)}) must be false`);
    }
    assert.equal(isOutsideLink("https://example.com/docs"), true);
    assert.equal(isOutsideLink("mailto:alice@example.com"), true);

    // 2. safeExternalUrl matrix.
    assert.equal(safeExternalUrl("javascript:alert(1)"), null);
    assert.equal(safeExternalUrl("data:text/html,hi"), null);
    assert.equal(safeExternalUrl("https://user@example.com/x"), null);
    assert.equal(safeExternalUrl("https://user:pass@example.com/x"), null);
    assert.equal(safeExternalUrl("https://127.0.0.1/callback", false), null);
    assert.equal(safeExternalUrl("http://127.0.0.1:8787/cb", false), null);
    assert.equal(safeExternalUrl("http://127.0.0.1:8787/cb", true), "http://127.0.0.1:8787/cb");
    assert.equal(safeExternalUrl("http://example.com/not-loopback", true), null);
    assert.equal(safeExternalUrl("https://example.com/ok", false), "https://example.com/ok");

    // 3. Markdown.tsx renderToStaticMarkup blocks raw HTML, images, relative/loopback/javascript links.
    const hostileMd = [
      '<script>alert("xss")</script><img src="https://evil.example/t.png" onerror="alert(1)">',
      "![tracker](https://evil.example/pixel.png)",
      "[relative](/api/reset)",
      "[loopback](https://127.0.0.1:8787/api/reset)",
      "[js](javascript:alert(1))",
      "[safe](https://example.com/guide)",
    ].join("\n\n");
    const html = renderToStaticMarkup(createElement(Markdown, { text: hostileMd }));
    assert.equal(/<script/i.test(html), false, "Markdown must never render raw <script>");
    assert.equal(/<img\b/i.test(html), false, "Markdown must never render <img> tags");
    assert.equal(/<[^>]+\bsrc\s*=/i.test(html), false, "Markdown must never emit HTML elements with src= attributes");
    assert.equal(/href="\/api\/reset"/i.test(html), false, "Markdown must never render relative links as <a href>");
    assert.equal(/href="https:\/\/127\.0\.0\.1/i.test(html), false, "Markdown must never render loopback links as <a href>");
    assert.equal(/href="javascript:/i.test(html), false, "Markdown must never render javascript: links");
    assert.match(html, /href="https:\/\/example\.com\/guide"[^>]*rel="noreferrer noopener"/, "Valid external https link must render safely");
  });

  it("F130: buildVisualExportBundle escapes hostile SVG/HTML/Mermaid payloads across every chart and graph type", () => {
    const xssSvg = '</text><script>alert(1)</script>';
    const xssAttr = '<a href="https://evil.example/x" onclick="alert(1)">bad</a>';
    const hostileMermaid = 'Node "quote" | pipe ```\n<script>alert(1)</script>';
    const spec = validateVisualSpec({
      title: `Report ${xssSvg}`,
      subtitle: hostileMermaid,
      ui: {
        type: "Stack",
        props: { gap: "md" },
        children: [
          {
            type: "BarChart",
            props: {
              title: `Bar ${xssSvg}`,
              items: [
                { label: xssSvg, value: 42 },
                { label: xssAttr, value: 18 },
              ],
            },
          },
          {
            type: "LineChart",
            props: {
              title: `Line ${xssSvg}`,
              labels: [xssSvg, "Q2"],
              series: [{ name: xssSvg, values: [10, 20] }],
            },
          },
          {
            type: "DonutChart",
            props: {
              title: `Donut ${xssSvg}`,
              slices: [
                { label: xssSvg, value: 60 },
                { label: xssAttr, value: 40 },
              ],
            },
          },
          {
            type: "CandlestickChart",
            props: {
              title: `Candle ${xssSvg}`,
              dates: [xssSvg, "Day 2"],
              candles: [
                [10, 15, 8, 17],
                [15, 12, 11, 16],
              ],
              overlays: [{ name: xssSvg, values: [12, 14] }],
            },
          },
          {
            type: "FlowGraph",
            props: {
              title: `Flow ${xssSvg}`,
              direction: "TB",
              nodes: [
                { id: "n1", label: hostileMermaid, detail: xssSvg },
                { id: "n2", label: "End", detail: "Safe" },
              ],
              edges: [{ from: "n1", to: "n2", label: 'edge | "quote" ```' }],
            },
          },
        ],
      },
    });

    const bundle = buildVisualExportBundle(spec, true);
    assert.equal(bundle.svgs.length, 5, "all 5 chart/graph types must produce SVGs");
    for (const file of bundle.svgs) {
      assert.ok(file.svg.startsWith("<svg"), `${file.path} must start with <svg`);
      assert.equal(/<script\b/i.test(file.svg), false, `${file.path} must contain zero <script> tags`);
      assert.equal(/\bon[a-z]+\s*=/i.test(file.svg), false, `${file.path} must contain zero inline event handlers`);
      assert.equal(/href\s*=\s*["']https?:/i.test(file.svg), false, `${file.path} must contain zero external hrefs`);
    }

    // Mermaid block inside report.md must not break out of fenced block, quotes, or edge pipes.
    const mermaidMatch = bundle.markdown.match(/```mermaid\n([\s\S]*?)\n```/);
    assert.ok(mermaidMatch, "FlowGraph must emit a fenced mermaid diagram");
    const mermaidBody = mermaidMatch[1];
    assert.equal(mermaidBody.includes("```"), false, "Mermaid body must not contain raw backtick fences");
    for (const line of mermaidBody.split("\n")) {
      if (line.includes("-->|")) {
        // Edge label between `-->|` and `|` must contain no unescaped inner `|`.
        const inner = line.slice(line.indexOf("-->|") + 4, line.lastIndexOf("|"));
        assert.equal(inner.includes("|"), false, `Mermaid edge label must not contain raw pipe: ${line}`);
      }
      if (line.includes('["')) {
        // Node label between `["` and `"]` must contain no unescaped inner `"`.
        const inner = line.slice(line.indexOf('["') + 2, line.lastIndexOf('"]'));
        assert.equal(inner.includes('"'), false, `Mermaid node label must not contain raw double quote: ${line}`);
      }
    }
  });

  it("F22: DesktopSessionManager with brokerVerifiesTargets delegates non-focus windowId verification to broker without calling list-windows", async (t) => {
    const broker = startTestBroker({ simulateDesktopEscape: true });
    t.after(() => broker.close());
    await broker.client.call("permissions.capabilities", { desktop: { enabled: true } });

    const calls: string[][] = [];
    const fakeRun: NonNullable<ConstructorParameters<typeof DesktopSessionManager>[0]>["runCommand"] = async (_bin, args) => {
      calls.push(args);
      if (args[0] === "list-windows") {
        return {
          ok: true,
          retrySafe: true,
          needsFreshSnapshot: false,
          rawStdout: "",
          data: {
            windows: [
              { id: "win_42", app: "Notes", bundle_id: "com.apple.Notes", title: "Scratch", focused: true },
            ],
          },
        };
      }
      return { ok: true, retrySafe: true, needsFreshSnapshot: false, rawStdout: "", data: {} };
    };

    const policy = { extraBlocked: [], ownPorts: [8787] };
    const target = { app: "Notes", bundleId: "com.apple.Notes", windowId: "win_42", windowTitle: "Scratch" };

    // 1. brokerVerifiesTargets: true + windowId + !requireFocus -> skips runtime list-windows (delegates to broker).
    const delegated = new DesktopSessionManager({
      runCommand: fakeRun,
      locateBinary: () => "/usr/local/bin/agent-desktop",
      brokerVerifiesTargets: true,
    });
    const resNoFocus = await delegated.verifyTarget("chat_f22", target, { policy, requireFocus: false });
    assert.equal(resNoFocus.windowId, "win_42");
    assert.equal(calls.filter((a) => a[0] === "list-windows").length, 0, "brokerVerifiesTargets must skip list-windows when requireFocus is false");

    // 2. brokerVerifiesTargets: true + requireFocus: true -> DOES call list-windows to enforce exclusive focus.
    const resFocus = await delegated.verifyTarget("chat_f22", target, { policy, requireFocus: true });
    assert.equal(resFocus.windowId, "win_42");
    assert.equal(calls.filter((a) => a[0] === "list-windows").length, 1, "requireFocus: true must still verify live window focus");

    // 3. brokerVerifiesTargets: false + !requireFocus -> calls list-windows in runtime.
    calls.length = 0;
    const runtimeChecked = new DesktopSessionManager({
      runCommand: fakeRun,
      locateBinary: () => "/usr/local/bin/agent-desktop",
      brokerVerifiesTargets: false,
    });
    const resRuntime = await runtimeChecked.verifyTarget("chat_f22", target, { policy, requireFocus: false });
    assert.equal(resRuntime.windowId, "win_42");
    assert.equal(calls.filter((a) => a[0] === "list-windows").length, 1);
  });
});
