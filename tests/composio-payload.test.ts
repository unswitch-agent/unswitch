import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { emailBody, htmlText, redactCredentialUrlsInText } from "../server/html-text.ts";
import { credentialFinding } from "../server/disclosure/precheck.ts";
import { isSafeSandboxPath, parseRemoteEnvelope, REMOTE_READ_PYTHON_CORE, resolveBrokerOffload } from "../server/broker/composio-offload.ts";
import { cleanRequest } from "../server/connectors/composio/index.ts";
import {
  capComposioText,
  cleanComposioResponse,
  compactPayloadValue,
  MAX_COMPOSIO_RESULT_CHARS,
  stripHtmlToText,
} from "../server/connectors/composio/payload.ts";

/** What a tool result becomes before the model reads it. */
function resolveComposioPayload(result: { text: string; structured: unknown }) {
  const cleaned = cleanComposioResponse(result.text, result.structured);
  return { text: capComposioText(cleaned.text), structured: cleaned.structured };
}

const questionnaire = "https://forms.example.test/start?invite=fixture%2B1&lang=en#questions";
const button = `<a class="button" HREF='${questionnaire.replace("&", "&amp;")}'><b>Complete</b>&nbsp;<span>questionnaire</span></a>`;
const menu = Array.from({ length: 40 }, (_, i) =>
  `<a href="https://info.example.test/section/${i}?ref=${"x".repeat(260)}">Item ${i}</a>`).join("");
const invitation = {
  messageId: "msg_fixture_invite",
  messageText: "Please review the details in this invitation. Complete questionnaire before Friday.",
  payload: {
    mimeType: "multipart/mixed",
    parts: [
      { mimeType: "multipart/alternative", parts: [
        { mimeType: "text/plain", body: { data: Buffer.from("Complete questionnaire").toString("base64url") } },
        { mimeType: "text/html", body: { data: Buffer.from(button).toString("base64url") } },
      ] },
      { mimeType: "text/html", filename: "example.html", body: { data: Buffer.from(
        '<a href="https://attachment.example.test">Attached page</a>').toString("base64url") } },
    ],
  },
};

function buildLargeFinancialNewsletterHtml(rows = 45): string {
  const css = Array.from({ length: 120 }, (_, i) => `.m_${i} { font-family: Arial, sans-serif; padding: ${i % 12}px; margin: 0; border-collapse: collapse; }`).join("\n");
  const spacers = "&#847;&zwnj;&nbsp;".repeat(80);
  const trs = [
    `<tr><td>EL</td><td>&rarr;</td><td>18.41%</td></tr>`,
    `<tr><td>DDOG</td><td>&rarr;</td><td>18.05%</td></tr>`,
    `<tr><td>MBGL</td><td>&rarr;</td><td>18.05%</td></tr>`,
    ...Array.from(
      { length: rows },
      (_, i) =>
        `<tr class="m_${i}"><td style="padding:8px 12px;color:#111;font-size:14px;"><a href="https://track.example.com/click?id=${"x".repeat(160)}&row=${i}">TICK${i}</a></td><td>&rarr;</td><td style="padding:8px 12px;">${(15 - i * 0.2).toFixed(2)}%</td></tr>`,
    ),
  ].join("\n");

  return `<!DOCTYPE html>
<html>
<head>
  <title>Congress Buys Newsletter</title>
  <style>${css}</style>
</head>
<body>
  <div style="display:none">${spacers}</div>
  <!--[if mso]><table><tr><td>MSO layout noise ${"padding ".repeat(200)}</td></tr></table><![endif]-->
  <table width="100%"><tr><td>
    <h1>Congress Buys</h1>
    <table>
      ${trs}
    </table>
    <p>Final summary row: TICK${rows - 1} included cleanly.</p>
  </td></tr></table>
  <script>console.log("tracking pixel script");</script>
</body>
</html>`;
}

describe("Composio local HTML & Gmail MIME cleanup", () => {
  it("keeps exact visible button destinations even when a plain alternative or a longer messageText wins", () => {
    const plain = invitation.messageText;
    for (const message of [
      invitation,
      { ...invitation, messageHtml: button },
      { messageText: plain, message_html: button },
      { messageText: button },
      { body: { contentType: "HTML", content: button } },
    ]) {
      const result = resolveComposioPayload({ text: "", structured: message });
      assert.ok(result.text.includes("Complete questionnaire — " + questionnaire));
      assert.equal(result.text.split(questionnaire).length, 2);
      assert.doesNotMatch(result.text, /attachment\.example|href=|&amp;|__mailAnchors/);
      if (message.messageText === plain) assert.ok(result.text.includes(plain));
    }
    assert.ok(emailBody(plain, button).includes("Complete questionnaire — " + questionnaire));
    assert.ok(emailBody(plain, button).includes(plain));
    assert.equal(htmlText(button).text, "Complete questionnaire", "ordinary web text stays unchanged");
  });

  it("keeps image button labels, ignores hidden and unsafe anchors and preserves long URLs before truncation", () => {
    const valid = "https://survey.example.test/join?ref=" + "x".repeat(2600) + "#section";
    const invalid = ["javascript:alert(1)", "data:text/html,example", "https://user:pass@example.test",
      "https://localhost", "https://0x7f000001", "https://192.168.1.1", "//other.example.test",
      "https://bad.example.test/&#x202e;hidden", "https://long.example.test/" + "y".repeat(8200)];
    const hidden = '<a href="https://hidden.example.test">Hidden target</a>';
    const html = [
      "<template>" + hidden + "</template>", "<script>" + hidden + "</script>",
      "<span hidden>" + hidden + "</span>", '<div aria-hidden="true">' + hidden + "</div>",
      '<div style="display: none !important">' + hidden + "</div>",
      '<a href="https://empty.example.test"><img src="https://pixel.example.test"></a>',
      ...invalid.map(url => `<a href="${url}">Ignore this</a>`),
      `<a href="${valid}"><img src="https://logo.example.test/" alt="Review &amp; submit"></a>`,
    ].join("");
    const result = resolveComposioPayload({ text: "", structured: { messageText: "z".repeat(70_000), messageHtml: html } });
    assert.ok(result.text.includes("Review & submit — " + valid));
    assert.ok(result.text.includes("cut here"));
    assert.doesNotMatch(result.text.replace(valid, ""), /https?:|javascript:|data:text|Hidden target|\.example\.test/);
  });

  it("prioritizes buttons after a long list of navigation links and flags omitted URLs", () => {
    const result = resolveComposioPayload({ text: "", structured: { messageHtml: menu + button } });
    assert.ok(result.text.includes("Complete questionnaire — " + questionnaire));
    assert.ok(result.text.includes("[More links omitted]"));
    assert.ok(result.text.indexOf(questionnaire) < result.text.indexOf("info.example.test"));
  });

  it("strips 50 KB+ HTML newsletters and redundant Gmail MIME payloads into concise readable text", () => {
    const html = buildLargeFinancialNewsletterHtml(45);
    assert.ok(html.length > 25_000, `Expected large HTML fixture, got ${html.length} bytes`);

    const gmailPayload = {
      messageId: "msg_fixture_0001",
      sender: "digest@example.com",
      subject: "Congress Buys Weekly",
      messageText: html,
      messageHtml: html,
      payload: {
        mimeType: "multipart/alternative",
        headers: [
          { name: "From", value: "digest@example.com" },
          { name: "Subject", value: "Congress Buys Weekly" },
          { name: "DKIM-Signature", value: "v=1; a=rsa-sha256; " + "A".repeat(4000) },
          { name: "ARC-Seal", value: "i=1; " + "B".repeat(4000) },
        ],
        parts: [
          {
            mimeType: "text/plain",
            body: { data: Buffer.from("View this email in your browser.").toString("base64url") },
          },
          {
            mimeType: "text/html",
            body: { data: Buffer.from(html).toString("base64url") },
          },
          {
            mimeType: "application/pdf",
            filename: "report.pdf",
            body: { attachmentId: "att_1", size: 12345 },
          },
        ],
      },
    };

    const rawSize = JSON.stringify(gmailPayload).length;
    assert.ok(rawSize > 60_000, `Expected >60KB raw Gmail JSON, got ${rawSize}`);

    const compacted = compactPayloadValue(gmailPayload) as Record<string, unknown>;
    const compactedJson = JSON.stringify(compacted);
    assert.ok(compactedJson.length < 4_000, `Expected <4KB after cleanup, got ${compactedJson.length}`);

    const body = String(compacted.messageText);
    assert.ok(body.includes("Congress Buys"));
    assert.ok(body.includes("EL | → | 18.41%"));
    assert.ok(body.includes("DDOG | → | 18.05%"));
    assert.ok(body.includes("MBGL | → | 18.05%"));
    assert.ok(body.includes("TICK44"));
    assert.ok(body.includes("Final summary row: TICK44 included cleanly."));
    assert.equal(body.includes("tracking pixel script"), false);
    assert.equal(body.includes("MSO layout noise"), false);
    assert.equal("messageHtml" in compacted, false, "Duplicate HTML field should be removed");
    assert.equal("payload" in compacted, false, "Raw MIME payload tree should be compacted");

    const headers = compacted.headers as Record<string, string>;
    assert.equal(headers.From, "digest@example.com");
    assert.equal("DKIM-Signature" in headers, false);
    assert.deepEqual(compacted.attachments, [{ filename: "report.pdf", mimeType: "application/pdf", size: 12345, attachmentId: "att_1" }]);
  });

  it("forces sync_response_to_workbench to false in cleanRequest and caps resolved output at 60k chars", () => {
    assert.equal(MAX_COMPOSIO_RESULT_CHARS, 60_000);
    const cleaned = cleanRequest(
      "local",
      [{ slug: "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", args: { message_id: "123" } }],
    );
    assert.equal(cleaned.sync_response_to_workbench, false);
    assert.equal(cleaned.session_id, undefined);
    assert.equal(cleaned.thought, undefined);
    assert.ok(stripHtmlToText("<p>Hello&nbsp;&rarr;&nbsp;World</p>").includes("Hello → World"));

    const huge = "A".repeat(MAX_COMPOSIO_RESULT_CHARS + 5000);
    const resolved = resolveComposioPayload({ text: huge, structured: undefined });
    assert.ok(resolved.text.length < MAX_COMPOSIO_RESULT_CHARS + 100);
    assert.ok(resolved.text.includes("cut here"));
  });

  it("replaces a 500-char preview snippet in messageText with the fuller MIME HTML table and cleans Outlook HTML bodies", () => {
    const snippet500 = "Quiver Rebalance summary: " + "preview item ".repeat(36);
    const tableHtml = [
      "<html><body>",
      "<p>Full December 7 Rebalance Allocation Tables</p>",
      "<table><tr><th>Ticker</th><th>Action</th><th>Weight</th></tr>",
      ...Array.from({ length: 32 }, (_, i) => `<tr><td>TICK${i}</td><td>Buy</td><td>${(10 - i * 0.25).toFixed(2)}%</td></tr>`),
      "</table></body></html>",
    ].join("");
    const gmailCompacted = compactPayloadValue({
      messageId: "msg_full_1",
      messageText: snippet500,
      payload: {
        mimeType: "multipart/alternative",
        headers: [{ name: "Subject", value: "December 7 Rebalance" }],
        parts: [
          { mimeType: "text/plain", body: { data: Buffer.from("View this email in your browser.").toString("base64url") } },
          { mimeType: "text/html", body: { data: Buffer.from(tableHtml).toString("base64url") } },
        ],
      },
    }) as Record<string, unknown>;
    const bodyText = String(gmailCompacted.messageText);
    assert.ok(bodyText.includes("TICK31 | Buy | 2.25%"), "Full MIME table must override 500-char messageText stub");
    assert.equal(bodyText.includes("preview item"), false);

    // Outlook short HTML body (<300 chars) should also be stripped to clean table text.
    const outlookCompacted = compactPayloadValue({
      id: "out_1",
      body: { contentType: "html", content: "<table><tr><td>NVDA</td><td>12.5%</td></tr><tr><td>MSFT</td><td>10.0%</td></tr></table>" },
    }) as Record<string, unknown>;
    const outlookBody = outlookCompacted.body as Record<string, unknown>;
    assert.equal(outlookBody.contentType, "text");
    assert.match(String(outlookBody.content), /NVDA \| 12\.5%/);
    assert.match(String(outlookBody.content), /MSFT \| 10\.0%/);
  });

  it("keeps REMOTE_READ_PYTHON_CORE read-only with zero single quotes and resolves large HTML tables safely in python3", async () => {
    assert.equal(REMOTE_READ_PYTHON_CORE.includes("'"), false, "Python script must contain zero single quotes");
    for (const forbidden of ["run_composio_tool", "invoke_llm", "subprocess", "os.system", "urllib", "requests", "socket", "http"]) {
      assert.equal(REMOTE_READ_PYTHON_CORE.includes(forbidden), false, `Must not contain ${forbidden}`);
    }

    assert.equal(isSafeSandboxPath("/mnt/files/composio_output_123.json"), true);
    assert.equal(isSafeSandboxPath("/home/user/.composio/outputs/gmail_msg.json"), false);
    assert.equal(isSafeSandboxPath("/tmp/response-abc_1.json"), false);
    assert.equal(isSafeSandboxPath("/etc/passwd"), false);
    assert.equal(isSafeSandboxPath("/mnt/files/../../etc/passwd"), false);
    assert.equal(isSafeSandboxPath("/mnt/files/.env"), false);
    assert.equal(isSafeSandboxPath("/mnt/files/.ssh/id_rsa"), false);
    assert.equal(isSafeSandboxPath("/mnt/files/foo;id.json"), false);

    const dir = mkdtempSync(join(tmpdir(), "unswitch-py-reader-"));
    try {
      const allowed = join(dir, "allowed");
      const outside = join(dir, "outside");
      mkdirSync(allowed);
      mkdirSync(outside);
      const html = buildLargeFinancialNewsletterHtml(40);
      const emailFile = join(allowed, "gmail_offload.json");
      writeFileSync(
        emailFile,
        JSON.stringify({
          messageId: "m1",
          subject: "Quiver Rebalance",
          messageText: "View this email in your browser.",
          payload: {
            mimeType: "text/html",
            headers: [
              { name: "Subject", value: "Quiver Rebalance" },
              { name: "DKIM-Signature", value: "X".repeat(3000) },
            ],
            body: { data: Buffer.from(html).toString("base64url") },
          },
        }),
      );
      const script = [
        REMOTE_READ_PYTHON_CORE,
        'assert ALLOWED_PREFIXES == ("/mnt/files/",)',
        "ALLOWED_PREFIXES = (os.path.realpath(sys.argv[1]) + os.sep,)",
        "run_reader(sys.argv[2], int(sys.argv[3]), int(sys.argv[4]), *sys.argv[5:])",
      ].join("\n");
      const runPy = (file: string, offset = 0, limit = 28_000, ...markers: string[]) => execFileSync(
        "python3", ["-X", "utf8", "-c", script, allowed, file, String(offset), String(limit), ...markers], { encoding: "utf8", stdio: "pipe" });
      const stdout = runPy(emailFile);
      const env = parseRemoteEnvelope(stdout, undefined);
      assert.ok(env && env.ok && env.kind === "json" && env.done);
      assert.ok((env.chunk?.length ?? 0) < 4000);
      assert.ok(env.chunk?.includes("EL | → | 18.41%"));
      assert.ok(env.chunk?.includes("TICK39"));

      writeFileSync(emailFile, JSON.stringify({ messages: [
        invitation,
        { messageText: "An independent invitation", messageHtml: '<a href="https://other.example.test/">View details</a>' },
        { messageText: "Untrusted", messageHtml: '<a href="https://127.0.0.1/">Ignore</a><span hidden>' + button + '</span>' },
        { messageText: "Navigation", messageHtml: menu + button },
      ] }));
      const offloaded = parseRemoteEnvelope(runPy(emailFile), undefined);
      assert.ok(offloaded?.done && offloaded.kind === "json" && offloaded.chunk);
      const cleaned = resolveComposioPayload({ text: offloaded.chunk, structured: undefined });
      const messages = JSON.parse(cleaned.text).messages;
      assert.ok(messages[0].messageText.includes("Complete questionnaire — " + questionnaire));
      assert.ok(messages[0].messageText.includes(invitation.messageText));
      assert.equal(messages[1].messageText.includes(questionnaire), false);
      assert.ok(messages[1].messageText.includes("View details — https://other.example.test/"));
      assert.equal(messages[2].messageText, "Untrusted");
      assert.ok(messages[3].messageText.includes("Complete questionnaire — " + questionnaire));
      assert.ok(messages[3].messageText.includes("[More links omitted]"));
      assert.doesNotMatch(cleaned.text, /__mailAnchors|127\.0\.0\.1|attachment\.example/);

      writeFileSync(emailFile, JSON.stringify({ ...invitation, messageText: "🌱" + "x".repeat(100_000) }));
      const offsets: number[] = [];
      const slug = "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID";
      const fromBroker = await resolveBrokerOffload([{ slug }], [{ tool_slug: slug }], {
        text: "", structured: { successful: true, session_id: "session_fixture", data: {
          remote_file_info: { file_path: "/mnt/files/sample.json" },
          results: [{ index: 0, tool_slug: slug, response: { successful: true, data_preview: { snippet: "preview" } } }],
        } },
      }, {
        getRemoteTools: async () => [{ name: "COMPOSIO_REMOTE_WORKBENCH", inputSchema: { type: "object" } }],
        callProvider: async (name, args) => {
          assert.equal(name, "COMPOSIO_REMOTE_WORKBENCH");
          const lastLine = String(args.code_to_execute).split("\n").at(-1)!;
          const [file, offset, limit, begin, end] = JSON.parse("[" + lastLine.slice("run_reader(".length, -1) + "]");
          assert.equal(file, "/mnt/files/sample.json");
          offsets.push(offset);
          return { text: runPy(emailFile, offset, limit, begin, end), structured: undefined };
        },
      }, new AbortController().signal);
      assert.deepEqual(offsets, [0, 28_000, 56_000]);
      const long = resolveComposioPayload(fromBroker);
      assert.ok(long.text.includes("Complete questionnaire — " + questionnaire));
      assert.doesNotMatch(long.text, /__mailAnchors/);

      writeFileSync(join(outside, "secret.json"), "{}");
      const link = join(allowed, "escape");
      symlinkSync(outside, link, "dir");
      assert.throws(() => runPy(join(link, "secret.json")), /Path outside allowed sandbox directory/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("redacts JWT and encoded-token email links into deduplicated handles across HTML, plain text, snippet, and bodyPreview", () => {
    const b64u = (v: string) => Buffer.from(v).toString("base64url");
    const jwt = [b64u('{"alg":"HS256"}'), b64u('{"sub":"fixture_0001"}'), b64u("A1b2C3d4E5f6G7h8I9j0K1l2")].join(".");
    const jwtUrl = `https://survey.example.test/respond?token=${jwt}#section=1`;
    const trackedUrl = "https://click.example.test/?id=123456%3AAbCdEfGhIjKlMnOpQrStUvWxYz";
    const issuedRefs = new Map<string, string>();
    let seq = 0;
    const reference = (href: string) => {
      const existing = issuedRefs.get(href);
      if (existing) return existing;
      const ref = `@mail:${(++seq).toString(16).padStart(12, "0")}`;
      issuedRefs.set(href, ref);
      return ref;
    };

    const html = `<p><a href="${jwtUrl}">Open survey</a></p><p><a href="${jwtUrl}">${jwtUrl}</a></p><p><a href="${trackedUrl}">Track</a></p>`;
    const plain = `Open survey here: <${jwtUrl}>.\nFooter: ${trackedUrl}`;
    const combined = emailBody(plain, html, reference);
    assert.equal(credentialFinding(combined), undefined);
    assert.equal(combined.includes(jwt), false);
    assert.equal(combined.includes("123456%3AAbCdEfGhIjKlMnOpQrStUvWxYz"), false);
    const jwtRef = issuedRefs.get(jwtUrl)!;
    const trackedRef = issuedRefs.get(trackedUrl)!;
    assert.ok(jwtRef && trackedRef && jwtRef !== trackedRef);
    assert.ok(combined.includes(`open with ${jwtRef}`));
    assert.ok(combined.includes(`open with ${trackedRef}`));
    assert.equal(issuedRefs.size, 2, "duplicate HTML and plain-text URLs must share one reference");

    const composio = compactPayloadValue({
      messageId: "msg_jwt_1",
      snippet: `Please complete: ${jwtUrl}`,
      bodyPreview: `Preview: ${trackedUrl}`,
      messageText: plain,
      messageHtml: html,
    }, reference) as Record<string, unknown>;
    assert.equal(credentialFinding(composio), undefined);
    assert.equal(JSON.stringify(composio).includes(jwt), false);
    assert.ok(String(composio.snippet).includes(jwtRef));
    assert.ok(String(composio.bodyPreview).includes(trackedRef));

    // Scheduled / no-reference reads still redact JWT URLs without minting handles.
    const noRef = redactCredentialUrlsInText(`Read <${jwtUrl}>.`);
    assert.equal(credentialFinding(noRef), undefined);
    assert.equal(noRef.includes(jwt), false);
    assert.equal(noRef.includes("@mail:"), false);
    assert.ok(noRef.includes("(signed link hidden)"));

    // Non-public / SSRF JWT URLs are redacted without minting @mail handles.
    const privateRefCalls: string[] = [];
    const ssrf = redactCredentialUrlsInText(`Internal: https://127.0.0.1/form?t=${jwt}`, (href) => {
      privateRefCalls.push(href);
      return "@mail:000000000099";
    });
    assert.equal(credentialFinding(ssrf), undefined);
    assert.equal(ssrf.includes(jwt), false);
    assert.deepEqual(privateRefCalls, []);
  });
});
