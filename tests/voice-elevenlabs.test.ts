// Which sentences ElevenLabs gets when it is the chosen voice, and which ones stay on this computer.
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { labelsForLocale } from "../shared/messages.ts";
import { SUPPORTED_LOCALES } from "../shared/brand.ts";
import type { ApprovalPart, Chat } from "../shared/types.ts";
import { toSpokenSentences } from "../shared/voice-speech.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { voiceRoutes } from "../server/voice/index.ts";
import { isOwnPhrase } from "../server/voice/own-phrases.ts";
import { pageWords } from "../src/locales/pages/index.ts";
import { translate } from "../src/locales/index.ts";
import type { MessageKey } from "../src/locales/en.ts";
import { approvalPrompt, spoken } from "../src/features/voice/voiceApproval.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

const json = (method: string, body: object) => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const REPLY = "You have three new messages.";

/** ElevenLabs is chosen, and the assistant is in the middle of a reply in a chat that has read mail. */
async function speaking(t: TestContext, allowed: "once" | "always" = "always") {
  const state = resetUser(LOCAL_USER), sent: string[] = [], checks: (() => void)[] = [];
  let checked = 0;
  const harness = startTestBroker({ reviewPermissionForTest: async () => allowed, classifyDisclosureForTest: async () => { checked++; checks.shift()?.(); return "low"; }, providerFetch: async (input, init) => {
    const { pathname } = new URL(input instanceof Request ? input.url : input);
    if (pathname === "/v1/voices") return Response.json({ voices: [] });
    if (!pathname.includes("/text-to-speech/")) return new Response("Not found", { status: 404 });
    sent.push(JSON.parse(String(init?.body)).text);
    return new Response(new Uint8Array(8), { headers: { "Content-Type": "audio/pcm" } });
  } });
  t.after(() => { harness.close(); resetUser(LOCAL_USER); });
  const settings = async (body: object) => assert.equal((await voiceRoutes.request("/settings", json("PUT", { provider: "elevenlabs", ...body }))).status, 200);
  await settings({ apiKey: "voice-fixture-voice-fixture-voice-fixture" });
  sent.length = 0;
  const chat: Chat = { id: "chat_fixture", title: "Mail", projectId: null, createdAt: 1, updatedAt: 1, model: null, pinned: false, memoryPaused: false,
    running: true, waiting: null, preview: "", privateSources: ["gmail"] };
  state.chats.push(chat);
  state.messages[chat.id] = [{ id: "msg_fixture_0001", chatId: chat.id, role: "assistant", createdAt: 1, status: "streaming", parts: [{ type: "text", id: "p", text: REPLY + " " }] }];
  const evidence = (more: { tokens?: [string, string][]; overflow?: boolean; incomplete?: boolean } = {}) => {
    (state.disclosureEvidence ??= {})[chat.id] = { tokens: [], results: [], overflow: false, incomplete: false, ...more };
  };
  evidence();
  const ask = async (body: object) => {
    const { headers, status } = await voiceRoutes.request("/speak", json("POST", { provider: "elevenlabs", ...body }));
    return [headers.get("x-voice-provider") ?? status, headers.get("x-voice-fallback-reason")];
  };
  return { chat, evidence, sent, settings, allow: () => { allowed = "always"; }, checks, checked: () => checked, reply: (text = REPLY) => ask({ text, chatId: chat.id, messageId: "msg_fixture_0001" }), phrase: (text: string, more = {}) => ask({ text, ownPhrase: true, ...more }) };
}
const CLOUD = ["elevenlabs", null], PRIVATE = ["device", "privacy"], LOCAL = ["device", null];

describe("a reply that ElevenLabs reads", () => {
  it("stays with ElevenLabs when the chat reads something new meanwhile, and is compared with that first", async t => {
    const { evidence, reply, sent, checks, checked } = await speaking(t);
    checks.push(() => evidence({ tokens: [["dana@example.test", "gmail"]] }));
    assert.deepEqual(await reply(), CLOUD);
    assert.equal(checked(), 2, "the sentence was checked again");
    checks.push(() => evidence({ tokens: [["three new messages", "gmail"]] }));
    assert.deepEqual(await reply(), PRIVATE);
    evidence();
    // A chat that never stops reading doesn't keep the sentence waiting for ever.
    let next = 0;
    checks.push(...Array.from({ length: 9 }, () => () => evidence({ tokens: [[`other-${++next}@example.test`, "gmail"]] })));
    assert.deepEqual(await reply(), PRIVATE);
    assert.equal(next, 3);
    assert.deepEqual(sent, [REPLY]);
  });

  it("follows Ask first and Always trust when not all of what the chat has read is known", async t => {
    const { chat, evidence, reply, sent, settings } = await speaking(t);
    const unknown = [{ overflow: true }, { incomplete: true }];
    for (const more of unknown) { evidence(more); assert.deepEqual(await reply(), PRIVATE); }
    assert.deepEqual(sent, []);
    await settings({ disclosurePolicy: "trust" });
    for (const more of unknown) { evidence(more); assert.deepEqual(await reply(), CLOUD); }
    // What isn't about private data still counts: a password or key, words that aren't in the reply, and an open question.
    const key = "Key sk-proj-1234567890abcdefghijklmnop.";
    const message = user(LOCAL_USER).messages[chat.id][0];
    message.parts = [{ type: "text", id: "p", text: `${REPLY} ${key} ` }];
    assert.deepEqual(await reply(key), PRIVATE);
    assert.deepEqual(await reply("Something else."), ["device", "unverified-reply"]);
    chat.waiting = "approval";
    assert.deepEqual(await reply(), ["device", "unverified-reply"]);
    chat.waiting = null;
    message.liveDelegation = { task: "Summarize the sample inbox." };
    assert.deepEqual(await reply(), PRIVATE);
    assert.deepEqual(sent, [REPLY, REPLY]);
  });
});

describe("what the app says by itself", () => {
  it("goes to ElevenLabs once that is allowed, and only when the server knows the phrase", async t => {
    const { chat, reply, phrase, sent, checked, allow } = await speaking(t, "once");
    const question = "Send this message? Say “Yes” or “No”.";
    assert.deepEqual(await phrase(question), LOCAL, "the vault would have to ask first");
    allow();
    assert.deepEqual(await reply(), CLOUD);
    const before = checked();
    chat.waiting = "approval";
    assert.deepEqual(await phrase(question), CLOUD);
    assert.equal(checked(), before, "there is nothing private to look for");
    for (const text of ["Send this message to Dana? Say “Yes” or “No”.", "Send this message? Say “Yes” or “Dana”.", "Dana wrote.", REPLY, "Yes"]) assert.deepEqual(await phrase(text), LOCAL, text);
    // A reply can't pass as a phrase, nor the other way round.
    assert.deepEqual(await phrase(question, { chatId: chat.id, messageId: "msg_fixture_0001" }), ["device", "unverified-reply"]);
    assert.deepEqual(sent, [REPLY, question]);
  });

  it("is known in every language, as a whole and sentence by sentence", () => {
    const card = (more: object): ApprovalPart => ({ type: "approval", id: "a", app: "gmail", kind: "send", title: "Mail to Dana", fields: [], status: "pending", ...more });
    const scope = (effect: string, spokenTarget?: string) => ({ effect, target: "id", ...(spokenTarget ? { spokenTarget } : {}) });
    for (const { code } of SUPPORTED_LOCALES) {
      const t = (key: MessageKey, vars?: Record<string, string | number>) => translate(code, key, vars);
      const approval = (more: object) => approvalPrompt(card(more), t, code).speech;
      const question = (words: string) => spoken(words, "", t("common.yes"), t("common.no"), t).speech;
      const known = [
        ...(["voice.screen.send", "voice.approval.write", "voice.approval.delete", "voice.screen.pressSpoken"] as const).map(key => question(t(key))),
        ...["read", "send", "share", "delete", "invite", "write"].map(kind => approval({ kind })),
        approval({ actionCount: 12 }), approval({ reason: "read-disclosure", actionCount: 2 }), approval({ reason: "desktop-receiver" }),
        approval({ app: "model-provider", oneTimeReason: "browser-model-switch", account: "OpenRouter" }), approval({ app: "model-provider", oneTimeReason: "browser-model-switch", account: "Dana" }),
        approval({ actionScopes: [scope("sendMail")] }), approval({ actionScopes: [scope("sendMail"), scope("draft"), scope("calendarInvite")] }), approval({ actionCount: 3, actionScopes: [scope("sendMail"), scope("draft")] }),
        t("voice.sendError"), t("voice.spoken.error"), t("voice.approval.failed"),
      ];
      const said = [...(["missing", "notAllowed", "failed", "byHand"] as const).map(name => t(`voice.screen.${name}`)), ...(["added", "saved", "savedAll", "deleted", "deletedAll"] as const).map(name => String(pageWords(code)?.[`event.${name}`]))]
        .flatMap(words => toSpokenSentences(words, true, code).sentences);
      for (const text of [...known, ...said]) assert.ok(isOwnPhrase(text, code), `${code}: ${text}`);
      const effect = labelsForLocale(code)["connector.sensitive.sendMail"];
      for (const text of [approval({ actionScopes: [scope("sendMail", "Dana")] }), question(t("voice.screen.press", { name: "Dana" })), effect, t("common.yes"), `${known[0]} Dana`, `Dana ${known[0]}`, "Dana", ""]) assert.ok(!isOwnPhrase(text, code), `${code}: ${text}`);
    }
  });
});
