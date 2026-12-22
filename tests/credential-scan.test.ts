import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeContext } from "@earendil-works/pi-ai";
import { checkApplicationData } from "../server/broker/transaction.ts";
import type { CredentialPlace } from "../server/disclosure/credential-place.ts";
import { credentialFinding, deterministicDisclosureCheck, isJwtOnlyUrlFinding, safeUrlDisplay } from "../server/disclosure/precheck.ts";
import { friendlyRunError } from "../server/engine/errors.ts";
import { modelToolResult } from "../server/engine/model-tool-result.ts";
import { RunSession } from "../server/engine/session.ts";
import { LOCAL_USER } from "../server/store/db.ts";
import { translator } from "../shared/messages.ts";
import type { Chat } from "../shared/types.ts";

const REQUEST = "We have several more consulting requests, let's answer to all of them using the web forms when they are offered";
// Assembled at run time so that no scanner reads the source as a leaked key.
const issued = (...parts: string[]) => parts.join("");
const RANDOM = "A1b2C3d4E5f6G7h8I9j0K1l2M3n4";

const ORDINARY = {
  "a service tier next to the word Basic": "I picked Basic Consulting/Advisory for the first request",
  "a skill list after the word basic": "They need basic HTML/CSS/JavaScript help",
  "services joined by a plus sign": "They chose Basic Website+Hosting",
  "a pair of nouns after the word bearer": "Send it to the bearer certificate/instrument desk",
  "a form address made of a number and a UUID": "Form 12345678:3f2504e0-4f89-41d3-9a0c-0305e82c3301 was submitted",
  "a form address made of a number and words": "Form 10001:consulting-request-contact-form was submitted",
  "a page address that starts with sk-": "Use https://www.example.test/sk-kontaktny-formular-konzultacie now",
  "a style name that starts with sk-": "The page still shows sk-fading-circle-spinner here",
  "a partner slash name after Basic": "Basic PartnerQ/Advisory",
  "an uppercase partner slash name after Basic": "Basic ACMEQ/Partner",
  "company names joined by a slash after Basic": "Basic OpenAI/Anthropic",
  "a product name with digits after Basic": "Basic Service365",
  "a year suffix after Basic": "Basic DataCenter2026",
  "uppercase acronyms joined by slashes after Basic": "Basic B2B/SaaS/Enterprise",
  "years joined by slash and plus after Basic": "Basic 2025/2026+Overview",
  "a partner slash name after Bearer": "Bearer PartnerQ/Advisory",
  "a colon form id with uppercase project words": "123456:ACMEQ_PARTNER_AI_Data_Center",
  "a colon form id with quarter and words": "123456:Q1-2026-AI-Data-Center-Demand",
  "a colon form id with a 32-char lowercase hex id": "12345678:3f2504e04f8941d39a0c0305e82c3301",
  "a page address starting with sk- and a quarter": "https://www.example.test/sk-q1-2026-ai-datacenter-survey",
};

const REAL = {
  "an OpenAI project key": issued("sk-", "proj-", RANDOM),
  "an OpenRouter key": issued("sk-", "or-v1-", "0a1b2c3d".repeat(8)),
  "an Anthropic key": issued("sk-", "ant-api03-", RANDOM),
  "a key of letters only": issued("sk-", "abcdefghijklmnopqrstuvwx"),
  "a key grouped in digits": issued("sk-", "1234-5678-9012-3456"),
  "a bot token": issued("123456789", ":", "AAF", RANDOM, "wxyz"),
  "a bot token that looks like words": issued("bot", "123456789", ":", "consulting-request-contact-form"),
  "a GitHub token": issued("ghp", "_", RANDOM),
  "an AWS key id": issued("AKIA", "ABCDEFGHIJKLMNOP"),
  "Basic credentials": issued("Basic ", Buffer.from("alice:correct horse").toString("base64")),
  "Basic credentials with accents": issued("Basic ", Buffer.from("josé:contraseña/ñandú").toString("base64")),
  "Basic credentials with an empty password": issued("Basic ", Buffer.from("apikey:").toString("base64")),
  "a Basic header with word-like text": issued("Authorization: ", "Basic Consulting/Advisory"),
  "a bearer token": issued("Bearer ", "a1B2".repeat(8)),
  "a bearer token with slashes": issued("Bearer ", "a1B2/c3D4+".repeat(4), "=="),
  "a hyphenated bearer token": issued("Bearer ", "static-service-token-value"),
  "a word-like key assigned to a field": issued("api_key=", "sk-", "company-master-access"),
  "a word-like key in a sentence label": issued("password: ", "sk-", "company-master-access"),
  "a real key after a word-like one": issued("sk-", "help-center-contact-form ", "sk-", "proj-", RANDOM),
  "a real key inside a word-like one": issued("sk-", "help-center-", "sk-", "proj-", RANDOM),
  "a private key": issued("-----BEGIN ", "PRIVATE KEY-----"),
};

const segment = (value: string) => Buffer.from(value).toString("base64url");
const WHOLE = {
  ...REAL,
  "a login token": [segment('{"alg":"HS256"}'), segment('{"sub":"fixture"}'), segment(RANDOM)].join("."),
  "a short token in a header": issued("Authorization: ", "Bearer ", "shorttok1"),
};
/** Requests are scanned as JSON, so each of these puts an escape right next to the secret. */
const POSITIONS: Record<string, (secret: string) => string> = {
  "at the start of a line": secret => "Here it is:\n" + secret + " and thanks",
  "on its own line": secret => "Here it is:\n" + secret + "\nThanks",
  "on its own Windows line": secret => "Here it is:\r\n" + secret + "\r\nThanks",
  "after a tab": secret => "key\t" + secret + "\tactive",
  "at the end of a line": secret => "Use " + secret + "\nThanks",
  "in double quotes": secret => 'Use "' + secret + '" for this',
  "in backticks": secret => "Use `" + secret + "` for this",
  "after a backslash": secret => "Saved in C:\\keys\\" + secret + " today",
  "before a backslash": secret => "Use " + secret + "\\ for this",
  "before a line that continues": secret => "curl -H " + secret + "\\\n  https://api.example.test",
  "in tool arguments": secret => JSON.stringify({ note: "Here it is:\n" + secret + "\nThanks" }),
  "in JSON inside JSON": secret => JSON.stringify({ body: JSON.stringify({ note: "Here it is:\n" + secret + "\nThanks" }) }),
  "after a unicode escape": secret => '{"note":"Here it is:\\u000a' + secret + '\\u003c"}',
};
/** What documentation and replies about an API print where a key would go. */
const PLACEHOLDERS = ["YOUR_API_KEY", "YOUR_ACCESS_TOKEN", "YOUR_TOKEN_HERE", "YOUR_OPENROUTER_API_KEY", "OPENROUTER_API_KEY", "your-api-key",
  "your-access-token", "your_token_here", "your.jwt.token", "yourAccessToken", "accessToken", "access_token", "SECRET_KEY", "my-token-here", "replace-with-your-key", "example-token", "INSERT_TOKEN_HERE",
  "xxxxxxxxxxxxxxxx", "eyJhbGciOiJIUzI1NiIs...", issued("sk-", "proj-", "..."), issued("sk-", "your-api-key-here"), issued("sk-", "xxxxxxxxxxxxxxxxxxxx"),
  issued("sk-", "or-v1-", "your-key-here")];

const userText = (content: string) => ({ messages: [{ role: "user", content }] });
/** Every way a request, a connector call or a tool result reaches the scan. */
const blockedBy = (text: string) => {
  const body = userText(text);
  return {
    request: credentialFinding(body) === "credential",
    // The Claude Code gateway scans the body as it arrives.
    gateway: credentialFinding(JSON.stringify(body)) === "credential",
    indentedGateway: credentialFinding(JSON.stringify(body, null, 2)) === "credential",
    connector: deterministicDisclosureCheck({ outgoing: { body: text }, intent: "", sources: [] }) === "high",
  };
};
const EVERYWHERE = { request: true, gateway: true, indentedGateway: true, connector: true };
const NOWHERE = { request: false, gateway: false, indentedGateway: false, connector: false };

function session(provider = "openrouter", requestText = REQUEST) {
  const model = { provider, id: "fixture/model", name: "Fixture" };
  const chat: Chat = { id: "credential-scan", title: "Consulting", projectId: null, createdAt: 1, updatedAt: 1, pinned: false,
    preview: "", running: false, waiting: null, model, memoryPaused: false, privateSources: [] };
  const run = new RunSession(LOCAL_USER, chat, model, [], { requestText });
  run.begin();
  return run;
}

const chatContext = (earlier: string) => structuredClone(normalizeContext({
  systemPrompt: "You are a helpful assistant.",
  messages: [
    { role: "user", content: "Answer the first consulting request", timestamp: 1 },
    { role: "assistant", content: [{ type: "text", text: earlier }], timestamp: 2 },
    { role: "user", content: REQUEST, timestamp: 3 },
  ] as never,
  tools: [],
}));

test("the reported message holds no credential", () => {
  assert.equal(credentialFinding(REQUEST), undefined);
});

for (const [name, text] of Object.entries(ORDINARY)) {
  test(`${name} does not block the next request`, async t => {
    const run = session();
    t.after(() => run.stop());
    assert.equal(credentialFinding(text), undefined);
    // Pi sends messages. Claude Code sends one prompt. The broker checks both again before dispatch.
    assert.equal(await run.reviewModelDisclosure(chatContext(text)), null);
    assert.equal(await run.reviewModelDisclosure({ systemPrompt: "", prompt: text + "\n\n" + REQUEST, tools: [] }), null);
    assert.doesNotThrow(() => checkApplicationData({ modelId: "fixture/model", context: chatContext(text), opts: {} }));
  });
}

for (const [name, text] of Object.entries(REAL)) {
  test(`${name} is still blocked`, async t => {
    const run = session();
    t.after(() => run.stop());
    assert.equal(credentialFinding(text), "credential");
    assert.ok(await run.reviewModelDisclosure(chatContext("Use " + text)));
    assert.ok(await run.reviewModelDisclosure({ systemPrompt: "", prompt: REQUEST + " " + text, tools: [] }));
    assert.throws(() => checkApplicationData({ modelId: "fixture/model", context: chatContext("Use " + text), opts: {} }), /Remove the credential/);
  });
}

for (const [position, place] of Object.entries(POSITIONS)) {
  test(`a real secret ${position} is blocked`, () => {
    for (const [name, secret] of Object.entries(WHOLE)) {
      assert.deepEqual(blockedBy(place(secret)), EVERYWHERE, name);
      assert.throws(() => checkApplicationData({ modelId: "fixture/model", context: chatContext(place(secret)), opts: {} }), /Remove the credential/, name);
    }
  });
  test(`ordinary text ${position} is not blocked`, () => {
    for (const text of Object.values(ORDINARY)) {
      // These start with other words, so also try the part that looks like a key.
      const start = text.search(/\b(?:basic|bearer|sk-|[0-9]{5}|https:)/i);
      for (const value of [text, text.slice(start), text.slice(start).split(" ").slice(0, /^b/i.test(text.slice(start)) ? 2 : 1).join(" ")]) {
        assert.deepEqual(blockedBy(place(value)), NOWHERE, value);
      }
    }
  });
  test(`a placeholder key ${position} is not blocked`, () => {
    for (const value of PLACEHOLDERS) {
      for (const text of [value, "Bearer " + value, "Authorization: Bearer " + value, "OPENROUTER_API_KEY=" + value]) {
        assert.deepEqual(blockedBy(place(text)), NOWHERE, text);
      }
    }
  });
}

test("words around a real value do not make it a placeholder", () => {
  for (const value of ["your-" + RANDOM, "YOUR_API_KEY_" + RANDOM, "token-" + RANDOM, RANDOM + "-token-here", "static-service-token", "attacker-token",
    // Someone could really have picked these, so they stay blocked.
    "my-secret-token", "my-api-key", "test-token-123", "demo-user-token", "secret-key", "static-token-there", "enterprise-service-token",
    "your-favorite-old-bicycle", "meet-me-over-here",
    RANDOM + "...", "x".repeat(8) + RANDOM, issued("sk-", "proj-", RANDOM, "...")]) {
    assert.equal(credentialFinding({ text: "Authorization: Bearer " + value + "\n" }), "credential", value);
  }
});

test("an OAuth challenge is not a bearer token", () => {
  const challenge = 'WWW-Authenticate: Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource"';
  assert.equal(credentialFinding({ text: challenge }), undefined);
  assert.equal(credentialFinding({ text: JSON.stringify({ header: challenge }) }), undefined);
  assert.equal(credentialFinding({ text: 'Authorization: Bearer resource_metadata="' }), "credential", "a real header is never a challenge");
});

test("a field name and a short value that only match together are still blocked", () => {
  const headers = { Authorization: issued("Bearer ", "shorttok1") };
  assert.equal(credentialFinding({ text: headers.Authorization }), undefined);
  assert.equal(credentialFinding({ headers }), "credential");
  assert.equal(credentialFinding({ arguments: JSON.stringify({ headers }) }), "credential");
  assert.equal(credentialFinding({ arguments: JSON.stringify({ call: JSON.stringify({ headers }) }) }), "credential");
});

test("a tool result is withheld for a real key on its own line and not for ordinary lines", async t => {
  const result = async (text: string) => {
    const run = session();
    t.after(() => run.stop());
    const sent = await modelToolResult(run, "fixture_page", { text, isError: false }, new AbortController().signal);
    return JSON.stringify(sent.content);
  };
  const page = [...Object.values(ORDINARY), ...PLACEHOLDERS.map(value => "Authorization: Bearer " + value)].join("\n");
  assert.equal(await result(page), JSON.stringify([{ type: "text", text: page }]));
  const key = REAL["an OpenAI project key"];
  const withheld = await result(page + "\n" + key + "\n");
  assert.match(withheld, /withheld/);
  assert.match(withheld, /credential or token/i);
  assert.equal(withheld.includes(key), false);
});

test("isJwtOnlyUrlFinding accepts only JWT-bearing HTTP(S) URLs and safeUrlDisplay hides the token", () => {
  const jwt = [segment('{"alg":"HS256"}'), segment('{"sub":"fixture"}'), segment(RANDOM)].join(".");
  const jwtUrl = `https://survey.example.test/forms/invite?loginToken=${jwt}#step=1`;
  assert.equal(isJwtOnlyUrlFinding(jwtUrl), true);
  assert.equal(isJwtOnlyUrlFinding({ url: jwtUrl }), true);
  assert.equal(isJwtOnlyUrlFinding({ url: jwtUrl, extra: "no" }), false);
  const safe = safeUrlDisplay(jwtUrl);
  assert.equal(safe, "https://survey.example.test/forms/invite…");
  assert.equal(credentialFinding(safe), undefined);

  const key = REAL["an OpenAI project key"];
  assert.equal(isJwtOnlyUrlFinding(`https://survey.example.test/forms?key=${key}`), false);
  assert.equal(isJwtOnlyUrlFinding(`https://survey.example.test/forms?t=${jwt}&key=${key}`), false);
  assert.equal(isJwtOnlyUrlFinding(`https://survey.example.test/forms?k=${encodeURIComponent(REAL["a private key"])}`), false);
  assert.equal(isJwtOnlyUrlFinding(`https://survey.example.test/forms?auth=${encodeURIComponent("Bearer " + jwt)}`), false);
  assert.equal(isJwtOnlyUrlFinding(`https://${jwt}.example.test/forms`), false);
  assert.equal(safeUrlDisplay(`https://${jwt}.example.test/forms`), "[signed link hidden]");
});

test("what cannot be scanned is still refused", () => {
  assert.equal(credentialFinding({ text: "\n".repeat(600_000) }), "uninspected", "the limit counts the request as it is sent");
  const loop: Record<string, unknown> = {};
  loop.self = loop;
  assert.equal(credentialFinding(loop), "uninspected");
});

test("a long run of backslashes is scanned quickly", () => {
  const started = performance.now();
  assert.equal(credentialFinding("\\".repeat(1_000_000)), undefined);
  assert.ok(performance.now() - started < 1_000);
});

for (const [where, before, after] of [["inside a line", "Use ", ""], ["on its own line", "Here it is:\n", "\nThanks"], ["in quotes after a tab", 'key\t"', '"\n']] as const)
test(`a refused request with a key ${where} names the part that holds it and never the key`, async t => {
  const key = REAL["an OpenAI project key"];
  const held = before + key + after;
  const context = "<turn-context>\nLocal time is 9:00 AM.\n</turn-context>";
  const file = "\n\nAttached file:\n<attached-file-0a1b name=\"brief.txt\">\n" + held + "\n</attached-file-0a1b>";
  const pi = (over: { system?: string; tool?: string; first?: string; reply?: string; result?: string; last?: string }) => structuredClone(normalizeContext({
    systemPrompt: over.system ?? "Be helpful.",
    messages: [
      { role: "user", content: over.first ?? "Answer the first request", timestamp: 1 },
      { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "form", arguments: { note: over.reply ?? "Hello" } }], timestamp: 2 },
      { role: "toolResult", toolCallId: "c1", toolName: "form", content: [{ type: "text", text: over.result ?? "Sent" }], isError: false, timestamp: 3 },
      { role: "user", content: context + "\n\n" + (over.last ?? REQUEST), timestamp: 4 },
    ] as never,
    tools: [{ name: "form", description: over.tool ?? "Fills a form", parameters: { type: "object", properties: {} } }] as never,
  }));
  const cases: [CredentialPlace, unknown, string?][] = [
    ["message", pi({ last: held }), held],
    ["attachment", pi({ last: REQUEST + file })],
    ["earlier", pi({ first: held })],
    ["reply", pi({ reply: held })],
    ["result", pi({ result: held })],
    ["instructions", pi({ system: held })],
    ["tools", pi({ tool: held })],
    // The newest message comes first: editing it in a new chat clears both.
    ["message", pi({ reply: held, last: held }), held],
  ];
  for (const [place, outgoing, request] of cases) {
    const run = session("openrouter", request);
    t.after(() => run.stop());
    run.recordTurnContext(context, [{ text: "Local time is 9:00 AM." }]);
    const blocked = await run.reviewModelDisclosure(outgoing);
    assert.ok(blocked);
    assert.equal(run.credentialPlace, place);
    assert.equal(blocked.includes(key), false);
  }

  // Claude Code gets one prompt made of labelled parts.
  const head = { text: "Earlier in this conversation, for context:" }, typed = { text: REQUEST };
  for (const [place, part] of [
    ["reply", { text: held, historyRole: "assistant" as const }],
    ["earlier", { text: held, historyRole: "user" as const }],
    ["result", { text: held, tool: "form" }],
  ] as const) {
    const run = session("claude-code");
    t.after(() => run.stop());
    const parts = [head, part, typed];
    assert.ok(await run.reviewModelDisclosure({ systemPrompt: "", prompt: parts.map(p => p.text + " ").join(""), tools: [] },
      undefined, false, undefined, parts));
    assert.equal(run.credentialPlace, place);
  }

  // Memory is a section of the instructions with its own page to edit it.
  const run = session();
  t.after(() => run.stop());
  run.recordSystemSections([{ text: "Be helpful." }, { text: "Saved context: " + held, source: "memory" }]);
  assert.ok(await run.reviewModelDisclosure(pi({ system: "Be helpful.\n\nSaved context: " + held })));
  assert.equal(run.credentialPlace, "memory");
  // A later clean request must not keep the old answer.
  run.recordSystemSections([{ text: "Be helpful." }]);
  assert.equal(await run.reviewModelDisclosure(pi({})), null);
  assert.equal(run.credentialPlace, undefined);
});

for (const locale of ["en", "pt-BR", "bg"]) {
  test(`${locale}: the card says where the text is and offers a step that can clear it`, () => {
    const t = translator(locale);
    const refusal = t("disclosure.credentialsBlocked");
    const card = (credentialPlace?: CredentialPlace, task?: "schedule" | "today", raw = refusal) =>
      friendlyRunError("OpenRouter", raw, undefined, { locale, credentialPlace, task });
    const details = new Set<string>();
    for (const place of ["message", "attachment", "earlier", "reply", "result"] as const) {
      const shown = card(place);
      assert.equal(shown.title, t("modelError.secretTitle"));
      assert.equal(shown.action, "new-chat", "the same request would fail again");
      details.add(shown.detail);
    }
    assert.deepEqual([card("memory").action, card("memory").secondaryAction], ["retry", "memory"]);
    assert.deepEqual([card("tools").action, card("tools").secondaryAction], ["retry", "connections"]);
    assert.equal(card("instructions").action, "retry");
    assert.deepEqual([card("message", "schedule").action, card("message", "schedule").secondaryAction], ["new-chat", "schedules"]);
    assert.deepEqual([card("reply", "schedule").action, card("reply", "schedule").secondaryAction], ["new-chat", "schedules"]);
    assert.equal(card("reply", "today").action, "retry");
    for (const shown of [card("memory"), card("tools"), card("instructions"), card("message", "schedule"), card("reply", "today"), card()]) details.add(shown.detail);
    assert.equal(details.size, 11, "every place has its own words");
    // The broker's own refusal carries no place and is always in English.
    assert.deepEqual(card(undefined, undefined, translator("en")("disclosure.credentialsBlocked")), card());
    for (const provider of ["OpenRouter", "Google Gemini", "Claude Code"]) {
      for (const key of ["Chat", "Message", "Attachment", "Earlier", "Reply", "Result", "Memory", "Instructions", "Tools", "Task", "Run"] as const) {
        const text = t(`modelError.secret${key}`, { provider });
        assert.ok(text.length <= 140, `${locale} ${key} ${provider}: ${text.length}`);
      }
    }
  });
}
