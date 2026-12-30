// Every way into Unswitch that bypasses the ordinary tool list: sandboxed code, the files it saves, and the calls the
// app makes for itself. Each one named in the manifest needs an allowed and a refused example here, counted by effect.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { registerBuiltInPlugins } from "../plugins/index.ts";
import { SlackDmChat } from "../plugins/slack-channel/chat.ts";
import { TelebeeInboundMonitor } from "../plugins/telebee/inbound-chat.ts";
import { TelegramChat } from "../plugins/telegram/chat.ts";
import { BrokerClient, withProviderDispatch } from "../server/broker/client.ts";
import { BrokerSlackChannel } from "../server/broker/slack-channel.ts";
import type { ToolSpec } from "../server/core/tools.ts";
import { codeSession } from "../server/engine/code-session.ts";
import { RunSession } from "../server/engine/session.ts";
import { addVerifiedFolder } from "../server/files/grants.ts";
import { RunMount } from "../server/files/run-mount.ts";
import { probeSandbox, resetFileHelper } from "../server/files/sandbox/index.ts";
import { buildNotesTools } from "../server/notes/tools.ts";
import { readNoteAsync, writeNoteAsync } from "../server/notes/store.ts";
import { setScheduledAccess } from "../server/schedules/connectors.ts";
import { createSchedule } from "../server/schedules/store.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { SLACK_CHANNEL_VAULT_KEY, TELEBEE_VAULT_KEY, TELEGRAM_VAULT_KEY } from "../server/store/vault-paths.ts";
import type { ApprovalPart, Chat } from "../shared/types.ts";
import { startTestBroker, type TestBrokerHarness } from "./helpers/broker-harness.ts";

interface Entry { name: string; policyOwners?: string[]; brokerOperation?: string }
const manifest = JSON.parse(fs.readFileSync(new URL("../formal/tool-policy-manifest.json", import.meta.url), "utf8")) as { tools: Entry[]; internalCalls?: Entry[] };
const model = { provider: "fixture", id: "fixture", name: "Fixture" };
registerBuiltInPlugins();

function sessionFor(t: TestContext, specs: ToolSpec[] = [], extra: Partial<Chat> = {}) {
  const state = user(LOCAL_USER);
  const chat: Chat = { id: "chat_entry_fixture", title: "Fixture", projectId: null, createdAt: 1, updatedAt: 1, model: null, pinned: false,
    memoryPaused: true, running: false, waiting: null, preview: "", privateSources: [], ...extra };
  state.chats = [chat];
  state.messages[chat.id] = [];
  const session = new RunSession(LOCAL_USER, chat, model, specs);
  t.after(() => session.stop());
  return session;
}

interface Outcome { effects: number; cards: number; asked?: number; refused?: string }
interface Example { title: string; work: (t: TestContext) => Promise<Outcome | void>; expected: Omit<Outcome, "refused">; reason?: RegExp }
interface Case { allow: Example[]; deny: Example[] }
const refusal = (refused: boolean, reason?: string) => refused ? { refused: reason ?? "No reason given." } : {};

/** Answers every card in the chat, and says how many there were. */
async function answering<T>(session: RunSession, decision: "approve" | "deny", work: Promise<T>) {
  const seen = new Set<string>();
  let result: { value: T } | undefined;
  let failure: { error: unknown } | undefined;
  void work.then(value => { result = { value }; }, (error: unknown) => { failure = { error }; });
  while (!result && !failure) {
    for (const part of session.current.parts ?? []) {
      if (part.type !== "approval" || part.status !== "pending" || seen.has(part.id)) continue;
      seen.add(part.id);
      assert.ok(session.decide({ partId: (part satisfies ApprovalPart).id, decision, via: "click" }));
    }
    await setImmediate();
  }
  if (failure) throw failure.error;
  return { value: result!.value, cards: seen.size };
}

/** A broker that can reach no provider. */
function localBroker(t: TestContext) {
  const broker = startTestBroker();
  t.after(broker.close);
  return broker;
}

/** A guest that never starts a virtual machine. It counts the scripts it was given. */
class CountingGuest extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  scripts: string[] = [];
  private rest = "";

  constructor() {
    super();
    this.stdin.on("data", (chunk: Buffer) => {
      const lines = (this.rest + chunk.toString("utf8")).split("\n");
      this.rest = lines.pop() ?? "";
      for (const line of lines) {
        if (line === "C+") this.send({ op: "ready" });
        else if (line.startsWith("C{")) {
          const frame = JSON.parse(line.slice(1)) as { op: string; script?: string };
          if (frame.op !== "exec") continue;
          this.scripts.push(frame.script ?? "");
          this.send({ op: "exit", stdout: "4", stderr: "", code: 0, signal: null });
        }
      }
    });
  }

  private send(frame: object) { this.stdout.write("C" + JSON.stringify(frame) + "\n"); }
  hello() { this.stdout.write("UNSWITCH-GUEST/1\n"); }
  kill() { this.stdout.end(); this.emit("close", 0, null); return true; }
}

/** One script asked for by a scheduled task, with sandboxed code turned on or off for tasks. */
async function runCode(t: TestContext, allowed: boolean) {
  localBroker(t);
  const state = user(LOCAL_USER);
  setScheduledAccess(state, "run_code", allowed);
  const { id } = createSchedule(LOCAL_USER, { name: "Fixture", prompt: "Add two numbers", schedule: { kind: "daily", time: "09:00" } });
  const guest = new CountingGuest();
  const real = BrokerClient.prototype.call;
  t.mock.method(BrokerClient.prototype, "call", function (this: BrokerClient, ...args: Parameters<BrokerClient["call"]>) {
    return args[0] === "sandbox.codeStatus" ? Promise.resolve(true) : real.apply(this, args);
  });
  t.mock.method(BrokerClient.prototype, "spawnSandboxed", async () => { void setImmediate().then(() => guest.hello()); return guest; });
  const session = sessionFor(t, [], { scheduledTaskId: id });
  const workspace = await codeSession(session);
  assert.ok(workspace);
  t.after(workspace.close);
  session.specs.set(workspace.tool.name, workspace.tool);
  const { value, cards } = await answering(session, "deny", session.callTool("run", "run_code", { script: "echo $((2 + 2))" }));
  return { effects: guest.scripts.length, cards, ...refusal(value.isError, value.text) };
}

/** One file saved from sandboxed code to a folder that never asks before a change. */
async function saveFromCode(t: TestContext, name: string, text: string) {
  const broker = localBroker(t);
  const status = await probeSandbox();
  if (status.level !== "os") return t.skip(status.detail);
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "unswitch-entry-points-")));
  t.after(() => { resetFileHelper(); fs.rmSync(folder, { recursive: true, force: true }); });
  await broker.client.call("permissions.folder", { path: folder, mode: "write" });
  const [grant] = addVerifiedFolder(LOCAL_USER, folder, "write", "never");
  assert.ok(grant);
  const session = sessionFor(t);
  const mount = new RunMount(session);
  const save = mount.reply({ method: "writeFile", name: `/${grant.id}/${name}`, data: Buffer.from(text).toString("base64") }, session.stopSignal);
  const { value, cards } = await answering(session, "deny", save);
  return { effects: fs.readdirSync(folder).length, cards, ...refusal("errno" in value, mount.refusedChanges()[0]?.reason) };
}

/** One line added to a note from the Canvas page. */
async function appendToNote(t: TestContext, file: string, decision: "approve" | "deny") {
  localBroker(t);
  const status = await probeSandbox();
  if (status.level !== "os") return t.skip(status.detail);
  t.after(resetFileHelper);
  await writeNoteAsync(LOCAL_USER, "Trips/Lisbon.md", "# Lisbon\n");
  const session = sessionFor(t, buildNotesTools(LOCAL_USER));
  assert.ok(session.ctx.appendToNote);
  const { value, cards } = await answering(session, decision, session.ctx.appendToNote({ path: file, content: "Total: €1,104", source: () => "calculator" }));
  const { content } = await readNoteAsync(LOCAL_USER, "Trips/Lisbon.md");
  return { effects: content.split("€1,104").length - 1, cards, ...refusal(value.isError, value.text) };
}

interface Channel {
  id: string;
  /** Saves a synthetic account and returns the reply Unswitch would send to a message from it. */
  reply: (broker: TestBrokerHarness, text: string) => Promise<ToolSpec>;
  isReply: (url: string, body: Record<string, unknown>) => boolean;
  answer: (url: string, body: Record<string, unknown>) => object;
}

const enrollment = "enrollment_fixture_0001";
const asTelebee = <T>(work: () => Promise<T>) => withProviderDispatch(() => {}, new AbortController().signal, work);
const channels: Record<string, Channel> = {
  telegram_owner_reply: {
    id: "telegram",
    async reply({ client, vault }, text) {
      const account = { enrollment, username: "example_bot", owner: 42 };
      vault.writeBlob(TELEGRAM_VAULT_KEY, { ...account, token: "123456:" + "B".repeat(35), offset: 1, lastUpdate: Date.now() });
      const { prompts: [prompt] } = await asTelebee(() => client.call<{ prompts: { ticket: string }[] }>("telegram.poll", { enrollment }));
      assert.ok(prompt);
      return new TelegramChat(account, () => true, () => {})["reply"](prompt.ticket, text);
    },
    isReply: url => url.endsWith("/sendMessage"),
    answer: url => ({ ok: true, result: url.endsWith("/getUpdates")
      ? [{ update_id: 1, message: { chat: { type: "private", id: 42 }, from: { id: 42, is_bot: false }, text: "What is on today?", message_id: 7, date: Math.floor(Date.now() / 1000) } }]
      : { message_id: 8, chat: { id: 42 } } }),
  },
  slack_channel_owner_reply: {
    id: "slack-channel",
    async reply({ client, vault }, text) {
      vault.writeBlob(SLACK_CHANNEL_VAULT_KEY, { botToken: "bot-fixture", appToken: "app-fixture", seenEventIds: [],
        enrollment: { id: enrollment, pairedAt: 1, workspaceId: "T00FIXTURE", ownerUserId: "U00FIXTURE", dmChannelId: "D00FIXTURE", botUserId: "U00BOT" } });
      const ticket = await client.call<string>("slackChannel.resume");
      return new SlackDmChat(LOCAL_USER)["replySpec"](enrollment, ticket, text);
    },
    isReply: url => url.endsWith("/chat.postMessage"),
    answer: () => ({ ok: true, channel: "D00FIXTURE", ts: "1700000001.000100" }),
  },
  telebee_inbound_lookup_reply: {
    id: "telebee",
    async reply({ client, vault }, text) {
      vault.writeBlob(TELEBEE_VAULT_KEY, { mode: "api-key", apiKey: "telebee_sk_" + "x".repeat(20), enrollment, inboundCapable: true });
      const event = await asTelebee(() => client.call<{ ticket: string; requestId: string }>("telebee.trackInbound", { enrollment, callId: "call_fixture_0001" }));
      return new TelebeeInboundMonitor(LOCAL_USER)["replySpec"](enrollment, "call_fixture_0001", event.requestId, event.ticket, text);
    },
    isReply: (url, body) => url.endsWith("/track") && "reply" in body,
    answer: (_url, body) => "reply" in body ? { ok: true } : { event: "request", pending: { request_id: "req_fixture_0001", prompt: "Is Alice free at 3 PM?" } },
  },
};

/**
 * One answer to a message from outside. Unswitch asks in the chat first, then the broker asks again before it sends.
 * The check for private data finds nothing, so a question in the chat can only come from the call's own review.
 */
async function sendReply(t: TestContext, name: string, chat: "approve" | "deny", broker: "approve" | "deny", readPrivate = true) {
  const channel = channels[name];
  assert.ok(channel);
  const asked: string[] = [];
  let effects = 0;
  const provider: typeof fetch = async (input, init) => {
    const { url } = new Request(input);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    if (channel.isReply(url, body)) effects++;
    return Response.json(channel.answer(url, body));
  };
  const harness = startTestBroker({ providerFetch: provider, telebeeFetch: provider, reviewPermissionForTest: async question => {
    asked.push(question.category);
    return broker === "approve" ? "once" : "deny";
  } });
  t.after(harness.close);
  t.mock.method(harness.broker["reviewer"], "assess", async () => "low");
  slackThrough(t, provider);
  user(LOCAL_USER).enabledExtensions[channel.id] = true;
  const spec = await channel.reply(harness, "Free after 4 PM.");
  const session = sessionFor(t);
  if (readPrivate) session.recordPromptSource("notes", true, "Private fixture");
  const { value, cards } = await answering(session, chat, session.callAdapter(spec, { text: "Free after 4 PM." }, session.stopSignal));
  return { effects, cards, asked: asked.length, ...refusal(value.isError, value.text) };
}

/** The Slack channel opens its own connection, so a synthetic Slack goes in through its constructor's option instead. */
function slackThrough(t: TestContext, provider: typeof fetch) {
  t.mock.method(BrokerSlackChannel.prototype, "resume", function (this: BrokerSlackChannel) {
    Object.defineProperty(this, "fetchImpl", { value: provider, configurable: true });
    const now = Date.now();
    const prompt = this.handleSocketEnvelope(JSON.stringify({ type: "events_api", envelope_id: "envelope_fixture_0001", payload: {
      type: "event_callback", event_id: "Ev00FIXTURE", team_id: "T00FIXTURE",
      event: { type: "message", channel_type: "im", channel: "D00FIXTURE", user: "U00FIXTURE", text: "What is on today?", ts: String(now / 1000 - 1) } } }));
    assert.ok(prompt);
    return prompt.ticket;
  });
}

const reply = (name: string): Case => ({
  allow: [{ title: "sends one reply after both questions", work: t => sendReply(t, name, "approve", "approve"), expected: { effects: 1, cards: 1, asked: 1 } }],
  deny: [
    { title: "sends nothing when the person declines in the chat", work: t => sendReply(t, name, "deny", "approve"),
      expected: { effects: 0, cards: 1, asked: 0 }, reason: /reviewed this and declined it/ },
    { title: "sends nothing when the person declines the broker's question", work: t => sendReply(t, name, "approve", "deny"),
      expected: { effects: 0, cards: 1, asked: 1 }, reason: /Permission declined or expired/ },
  ],
});
const cases: Record<string, Case> = {
  run_code: {
    allow: [{ title: "runs a task's script once when code is on for tasks", work: t => runCode(t, true), expected: { effects: 1, cards: 0 } }],
    deny: [{ title: "runs nothing when code is off for tasks", work: t => runCode(t, false), expected: { effects: 0, cards: 0 }, reason: /turned off for scheduled tasks/ }],
  },
  files_commit: {
    allow: [{ title: "saves a text file", work: t => saveFromCode(t, "summary.txt", "Four"), expected: { effects: 1, cards: 0 } }],
    deny: [{ title: "saves no script", work: t => saveFromCode(t, "install.sh", "echo four"), expected: { effects: 0, cards: 0 }, reason: /only be changed inside the code sandbox/ }],
  },
  notes_write: {
    allow: [{ title: "adds the line to a note after approval", work: t => appendToNote(t, "Trips/Lisbon.md", "approve"), expected: { effects: 1, cards: 1 } }],
    deny: [
      { title: "adds nothing when the person declines", work: t => appendToNote(t, "Trips/Lisbon.md", "deny"), expected: { effects: 0, cards: 1 }, reason: /reviewed this and declined it/ },
      { title: "adds nothing outside the notes", work: t => appendToNote(t, "../Lisbon.md", "approve"), expected: { effects: 0, cards: 0 }, reason: /not allowed in notes/ },
    ],
  },
  telegram_owner_reply: {
    allow: [
      ...reply("telegram_owner_reply").allow,
      // Slack and Telebee ask in the chat every time.
      { title: "asks only at the broker when the chat read nothing private", work: t => sendReply(t, "telegram_owner_reply", "deny", "approve", false),
        expected: { effects: 1, cards: 0, asked: 1 } },
    ],
    deny: reply("telegram_owner_reply").deny,
  },
  slack_channel_owner_reply: reply("slack_channel_owner_reply"),
  telebee_inbound_lookup_reply: reply("telebee_inbound_lookup_reply"),
};

test("each entry point outside the ordinary tools has an owner, an allowed example and a refused one", () => {
  const internal = manifest.internalCalls ?? [];
  const owned = manifest.tools.filter(entry => entry.policyOwners);
  assert.deepEqual(owned.map(entry => entry.name), ["run_code"]);
  assert.deepEqual([...owned, ...internal].map(entry => entry.name).toSorted(), Object.keys(cases).toSorted());
  for (const entry of internal) assert.ok(entry.policyOwners?.length, entry.name);
  for (const [name, { allow, deny }] of Object.entries(cases)) assert.ok(allow.length && deny.length && deny.every(({ reason }) => reason), name);
  assert.deepEqual(internal.flatMap(entry => entry.brokerOperation ?? []).toSorted(), ["slackChannel.reply", "telebee.replyLookup", "telegram.reply"]);
});

for (const [name, { allow, deny }] of Object.entries(cases)) {
  test(name, { timeout: 60_000 }, async t => {
    for (const { title, work, expected, reason } of [...allow, ...deny]) {
      await t.test(title, async inner => {
        resetUser(LOCAL_USER);
        const outcome = await work(inner);
        if (!outcome) return;
        const { refused, ...counts } = outcome;
        assert.deepEqual(counts, expected, refused);
        // A refusal for another reason, such as a broken fixture, would prove nothing about the policy.
        if (reason) assert.match(refused ?? "", reason);
        else assert.equal(refused, undefined);
      });
    }
  });
}
