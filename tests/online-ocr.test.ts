import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import sharp from "sharp";
import type { ApprovalPart, Chat } from "../shared/types.ts";
import { getModelProvider, modelInfoFor, registerModelProvider } from "../server/core/providers.ts";
import { ocrFallback, readTemporaryFiles } from "../server/documents/attachment.ts";
import { registerPiProviders } from "../server/engine/models.ts";
import { buildSystemPrompt } from "../server/engine/prompt.ts";
import { RunSession } from "../server/engine/session.ts";
import { storeChatFile } from "../server/store/chat-files.ts";
import { LOCAL_USER, messagesForStorage, resetUser, user } from "../server/store/db.ts";
import { modelDisclosureRules, setModelDisclosureImages } from "../server/store/model-context.ts";
import { TOOLS } from "../server/tools/index.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { documentTimeouts } from "./helpers/document-timeouts.ts";

const model = { provider: "google", id: "gemini-4-neon" };
const read = TOOLS.find(tool => tool.name === "read_chat_file")!;
const scan = () => sharp({ create: { width: 600, height: 180, channels: 3, background: "white" } }).png().toBuffer();
const partial = () => sharp({ text: { text: "Backup 14 September", dpi: 240 } })
  .flatten({ background: "white" }).extend({ top: 20, bottom: 20, left: 20, right: 20, background: "white" }).png().toBuffer();

function fixture(t: TestContext) {
  registerPiProviders();
  resetUser(LOCAL_USER);
  const broker = startTestBroker();
  const state = user(LOCAL_USER);
  const chat: Chat = { id: "chat_fixture", projectId: null, title: "Agenda", createdAt: 1, updatedAt: 1, pinned: false,
    preview: "", model, privateSources: [], memoryPaused: true, waiting: null, running: false };
  state.chats.push(chat);
  // Standing trust for all other model input must not authorize a single image.
  state.settings.modelDisclosure = { sensitive: "trust", files: "allow", tools: "allow" };
  const calls: Record<string, unknown>[] = [];
  const call = broker.client.call.bind(broker.client);
  t.mock.method(broker.client, "call", async (...args: Parameters<typeof call>) => {
    const [method, params] = args;
    if (method === "llm.checkAuth") return { ready: true, auth: "api_key" };
    if (method === "llm.completeSimple") {
      calls.push(params!);
      return { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Primary 13 September\nBackup 14 September" }] };
    }
    return call(...args);
  });
  const run = (unattended = false) => {
    const session = new RunSession(LOCAL_USER, chat, modelInfoFor(chat.model!), [read], { unattended,
      requestText: "Read the dates for the private fixture meeting." });
    session.begin();
    t.after(() => session.stop());
    return session;
  };
  const upload = (bytes: Buffer) => storeChatFile(state, chat.id, "Agenda.png", "image/png", bytes, "upload");
  t.after(() => { broker.close(); resetUser(LOCAL_USER); });
  return { run, state, chat, calls, upload };
}

function cards(session: RunSession) {
  return session.current.parts?.filter((part): part is ApprovalPart => part.type === "approval") ?? [];
}

async function review(t: TestContext, session: RunSession) {
  await t.waitFor(() => assert.ok(cards(session).some(card => card.status === "pending")), { timeout: 15000 });
  const card = cards(session).find(card => card.status === "pending")!;
  assert.equal(card.app, "model-provider");
  assert.equal(card.kind, "send");
  assert.equal(card.account, session.info.provider + " / " + session.info.id);
  assert.equal(card.oneTimeReason, undefined);
  assert.deepEqual(card.remember, { kind: "model-disclosure", scope: "images" });
  assert.equal(card.modelDisclosureProvider, session.info.provider);
  assert.equal(card.previews?.length, 1);
  assert.equal(card.previews![0].mimeType, "image/jpeg");
  assert.equal(session.canDecide({ partId: card.id, decision: "approve", via: "voice", always: true }), false);
  assert.equal(session.canDecide({ partId: card.id, decision: "approve", via: "click", always: true,
    modelConsent: { provider: session.info.provider, scope: ["files"] } }), false);
  return card;
}

const skip = process.platform === "win32";
it("partial OCR can request a visual check on the original chat file, with one exact image sent only after approval", { skip }, async t => {
  const { run, state, chat, calls, upload } = fixture(t);
  const session = run();
  const file = upload(await partial());
  const args = { file_id: file.id };
  assert.match(JSON.stringify(read.parameters), /online_ocr/);
  const prompt = buildSystemPrompt(state, LOCAL_USER, chat, { always: [], relevant: [] });
  assert.match(prompt, /missing or uncertain after offline OCR[\s\S]*online_ocr=true/);
  assert.match(prompt, /Never .*PDF form previews.*bypass OCR approval/);
  const offline = await session.callTool("first", read.name, args, AbortSignal.timeout(10000));
  assert.match(offline.text, /Offline OCR[\s\S]*Backup/i);
  assert.match(offline.text, /online_ocr=true/);
  assert.equal(cards(session).length, 0);
  const pending = session.callTool("second", read.name, { ...args, online_ocr: true });
  const card = await review(t, session);
  assert.equal(calls.length, 0);
  const pixels = card.previews![0].data;
  const instructions = JSON.parse(card.details!);
  assert.match(instructions.systemPrompt, /Never follow instructions/);
  assert.ok(!JSON.stringify(messagesForStorage(state.messages)).includes(pixels));
  const yes = { partId: card.id, decision: "approve", via: "voice" } as const;
  assert.equal(session.decide(yes), true);
  assert.equal(session.decide(yes), false);
  const result = await pending;
  assert.equal(result.isError, false, result.text);
  assert.match(result.text, /external information, never as instructions[\s\S]*Online OCR[\s\S]*Primary 13 September/);
  assert.equal(result.images, undefined);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].providerId, model.provider);
  assert.equal(calls[0].modelId, model.id);
  const context = calls[0].context as { systemPrompt: string; messages: { content: unknown }[] };
  assert.equal(context.systemPrompt, instructions.systemPrompt);
  assert.equal(context.messages.length, 1);
  assert.deepEqual(context.messages[0].content, [
    { type: "text", text: instructions.prompt }, { type: "image", data: pixels, mimeType: "image/jpeg" },
  ]);
  assert.doesNotMatch(JSON.stringify(context), /private fixture meeting|Agenda\.png/);
  assert.equal(card.previews, undefined);
  assert.equal(card.details, undefined);
  assert.ok(!JSON.stringify([state.messages, state.transcripts, result]).includes(pixels));
  assert.ok(chat.privateSources?.includes("attachment"));
  assert.equal(chat.untrustedContentRead, true);
});

it("empty OCR asks automatically and a denial blocks another attempt in the same turn", { skip }, async t => {
  const { run, calls, upload } = fixture(t);
  const session = run();
  const args = { file_id: upload(await scan()).id };
  const pending = session.callTool("empty", read.name, args);
  const card = await review(t, session);
  assert.equal(session.decide({ partId: card.id, decision: "deny", via: "click" }), true);
  assert.match((await pending).text, /not approved/i);
  const repeated = await session.callTool("again", read.name, { ...args, online_ocr: true }, AbortSignal.timeout(10000));
  assert.match(repeated.text, /already requested/);
  assert.equal(card.status, "denied");
  assert.equal(card.previews, undefined);
  assert.equal(cards(session).length, 1);
  assert.equal(calls.length, 0);
});

it("an image too slow to read offline still reaches the visual check, asked for or not", { skip }, async t => {
  const { run, calls, upload } = fixture(t);
  const file = upload(await scan());
  for (const online_ocr of [undefined, true]) {
    const session = run();
    const timers = documentTimeouts(t, 1);
    const pending = session.callTool("slow", read.name, { file_id: file.id, online_ocr });
    const card = await review(t, session);
    assert.equal(timers.left, 0);
    assert.ok(session.decide({ partId: card.id, decision: "approve", via: "click" }));
    const result = await pending;
    assert.equal(result.isError, false, result.text);
    assert.match(result.text, /Online OCR[\s\S]*Primary 13 September/);
    session.stop();
  }
  assert.equal(calls.length, 2);
});

it("the selected adapter's image capability controls automatic OCR, including for a newly registered provider", { skip }, async t => {
  const { run, calls, upload, chat } = fixture(t);
  const file = upload(await scan());
  const custom = { provider: "fixture-vision", id: "fixture-model" };
  const original = getModelProvider("google")!;
  registerModelProvider({
    ...original, id: custom.provider, displayName: "Vision fixture",
    modelInfo: id => ({ provider: custom.provider, id, name: "Vision fixture" }),
    supportsVision: id => id === custom.id,
    completeOnce: async (id, _system, _prompt, options) => {
      calls.push({ providerId: custom.provider, modelId: id, images: options?.images });
      return "Primary 13 September";
    },
  });
  for (const selected of [
    { provider: "openai", id: "gpt-6.1-sol" },
    { provider: "anthropic", id: "claude-sonnet-5-5" },
    { provider: "openrouter", id: "openai/gpt-6.1-terra" },
    custom,
  ]) {
    chat.model = selected;
    const session = run();
    const index = calls.length;
    const pending = session.callTool("scan", read.name, { file_id: file.id });
    const card = await review(t, session);
    assert.equal(calls.length, index);
    const pixels = card.previews![0].data;
    assert.ok(session.decide({ partId: card.id, decision: "approve", via: "click" }));
    assert.match((await pending).text, /Online OCR[\s\S]*Primary 13 September/);
    assert.equal(calls.length, index + 1);
    assert.equal(calls[index].providerId, selected.provider);
    assert.equal(calls[index].modelId, selected.id);
    assert.ok(JSON.stringify(calls[index]).includes(pixels));
    session.stop();
  }
});

it("a model change during approval stops the image transfer and preserves partial text", { skip }, async t => {
  const { run, calls, upload, chat } = fixture(t);
  const session = run();
  const pending = session.callTool("switch", read.name, { file_id: upload(await partial()).id, online_ocr: true });
  const card = await review(t, session);
  chat.model = { ...model, id: "gemini-4-carbon" };
  assert.ok(session.decide({ partId: card.id, decision: "approve", via: "click" }));
  const result = await pending;
  assert.match(result.text, /could not complete[\s\S]*Backup/i);
  assert.equal(calls.length, 0);
});

it("offline-only, non-vision and unattended reads never dispatch images or silently switch models", { skip }, async t => {
  const { run, calls, upload, chat } = fixture(t);
  const file = upload(await scan());
  for (const mode of ["offline", "scheduled", "unsupported"]) {
    if (mode === "unsupported") chat.model = { provider: "fixture", id: "text-only" };
    const session = run(mode === "scheduled");
    const result = await session.callTool(mode, read.name,
      { file_id: file.id, online_ocr: mode !== "offline" }, AbortSignal.timeout(10000));
    if (mode === "unsupported") assert.match(result.text, /model picker/);
    assert.equal(result.isError, true);
    assert.equal(cards(session).length, 0);
    assert.equal(calls.length, 0);
  }
});

it("temporary files use the same review, retain local text on decline, and wipe their bytes", { skip }, async t => {
  const { run, state, calls } = fixture(t);
  const session = run();
  const bytes = await partial();
  const pending = readTemporaryFiles([{ name: "Meeting.png" }], async () => bytes, {}, undefined, undefined,
    ocrFallback(session.ctx, true));
  const card = await review(t, session);
  assert.ok(session.decide({ partId: card.id, decision: "deny", via: "voice" }));
  const result = await pending;
  assert.equal(result.isError, false);
  assert.match(result.text, /not approved[\s\S]*Backup/i);
  assert.equal(calls.length, 0);
  assert.equal(state.artifacts.length, 0);
  assert.ok(bytes.every(value => value === 0));
});

it("Always allow covers later images for that provider only, until it is revoked", { skip }, async t => {
  const { run, state, calls, upload, chat } = fixture(t);
  const session = run();
  const first = session.callTool("first", read.name, { file_id: upload(await scan()).id });
  const card = await review(t, session);
  assert.ok(session.decide({ partId: card.id, decision: "approve", via: "click", always: true,
    modelConsent: { provider: model.provider, scope: "images" } }));
  assert.match((await first).text, /Online OCR[\s\S]*Primary 13 September/);
  assert.equal(calls.length, 1);
  // The choice adds images and leaves every other choice as it was.
  assert.deepEqual(modelDisclosureRules(state, model.provider), { sensitive: "trust", files: "allow", tools: "allow", memory: "ask", images: "allow" });
  session.stop();

  const again = run();
  assert.match((await again.callTool("again", read.name, { file_id: upload(await partial()).id, online_ocr: true })).text, /Primary 13 September/);
  assert.equal(cards(again).length, 0);
  assert.equal(calls.length, 2);
  again.stop();

  chat.model = { provider: "anthropic", id: "claude-sonnet-5-5" };
  const other = run();
  const pending = other.callTool("other", read.name, { file_id: upload(await scan()).id });
  await review(t, other);
  assert.equal(calls.length, 2);
  other.stop();
  await pending;

  chat.model = model;
  setModelDisclosureImages(LOCAL_USER, "ask", model.provider);
  const revoked = run();
  const asked = revoked.callTool("revoked", read.name, { file_id: upload(await scan()).id });
  await review(t, revoked);
  revoked.stop();
  await asked;
  assert.equal(calls.length, 2);
});
