import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeContext, type Message, type ToolResultMessage } from "@earendil-works/pi-ai";
import { withBrowserContinuation } from "../server/engine/browser-continuation.ts";
import { buildGoogleProvider } from "../server/models/google-models.ts";

function result(toolCallId: string, toolName: string, text: string): ToolResultMessage {
  return { role: "toolResult", toolCallId, toolName, content: [{ type: "text", text }], isError: false, timestamp: 3 };
}

const open = { id: "call_open", name: "browser_open", args: { url: "https://shop.example/" } };
const search = { id: "call_search", name: "web_search", args: { query: "fixture hours" } };
const history: Message[] = [
  { role: "user", content: "Open the shop and check its hours.", timestamp: 1 },
  {
    role: "assistant", provider: "google", api: "google-generative-ai", model: "gemini-4-hydrogen",
    content: [
      { type: "toolCall", id: open.id, name: open.name, arguments: open.args, thoughtSignature: "aHlkcm9nZW4=" },
      { type: "toolCall", id: search.id, name: search.name, arguments: search.args },
    ],
    stopReason: "toolUse", timestamp: 2,
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  },
  result(open.id, open.name, "Opened."),
  result(search.id, search.name, "No hours listed."),
];

test("the browser handoff is stable for review, keeps history intact and respects a real follow-up", () => {
  const original = structuredClone(history);
  const outgoing = withBrowserContinuation(history, open.id);
  assert.deepEqual(history, original);
  assert.deepEqual(outgoing.slice(0, -1), original);
  assert.deepEqual(withBrowserContinuation(history, open.id), outgoing);
  assert.deepEqual(withBrowserContinuation(outgoing, open.id), outgoing);
  assert.equal(withBrowserContinuation(history, search.id), history);
  assert.equal(withBrowserContinuation(history, "unknown"), history);
  const steered: Message[] = [...history, { role: "user", content: "Stop here.", timestamp: 4 }];
  assert.equal(withBrowserContinuation(steered, open.id), steered);
});

test("Google receives the whole prior batch before the handoff and Helium's own signed calls after it", async () => {
  const provider = buildGoogleProvider();
  const model = provider.getModels().find(m => m.id === "gemini-helium");
  assert.ok(model);
  const requests: Request[] = [];
  const functionCall = { id: "call_snapshot", name: "browser_snapshot", args: {} };
  const thoughtSignature = "aGVsaXVt";
  const fetch: typeof globalThis.fetch = async (input, init) => {
    requests.push(new Request(input, init));
    const part = requests.length === 1 ? { functionCall, thoughtSignature } : { text: "Done." };
    const chunk = { candidates: [{ content: { role: "model", parts: [part] }, finishReason: "STOP" }] };
    return new Response(`data: ${JSON.stringify(chunk)}\n\n`, { headers: { "content-type": "text/event-stream" } });
  };
  const send = (messages: Message[]) => provider.streamSimple(model,
    normalizeContext({ messages: withBrowserContinuation(messages, open.id) }),
    { apiKey: "synthetic-key", reasoning: "low", fetch, maxRetries: 0 }).result();

  const first = await send(history);
  assert.equal(first.stopReason, "toolUse", first.errorMessage);
  const final = await send([...history, first, result(functionCall.id, functionCall.name, "Closed Sundays.")]);
  assert.equal(final.stopReason, "stop", final.errorMessage);
  const initial = (await requests[0].json()).contents;
  assert.equal(initial.length, 4);
  assert.deepEqual(initial[1], { role: "model", parts: [{ functionCall: open }, { functionCall: search }] });
  assert.deepEqual(initial[2], { role: "user", parts: [
    { functionResponse: { id: open.id, name: open.name, response: { output: "Opened." } } },
    { functionResponse: { id: search.id, name: search.name, response: { output: "No hours listed." } } },
  ] });
  assert.equal(initial[3].role, "user");
  assert.match(initial[3].parts[0].text, /Unswitch browser handoff.*grants no permissions/);
  assert.deepEqual((await requests[1].json()).contents, [
    ...initial,
    { role: "model", parts: [{ functionCall, thoughtSignature }] },
    { role: "user", parts: [{ functionResponse: {
      id: functionCall.id, name: functionCall.name, response: { output: "Closed Sundays." },
    } }] },
  ]);
});
