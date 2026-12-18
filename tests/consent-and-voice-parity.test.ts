import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import {
  CONSENT_REGISTRY,
  REMEMBER_OFFER_UI,
  deriveRememberOffer,
  type RememberOffer,
  type ReusableConsentKind,
} from "../shared/consent-registry.ts";
import type { ApprovalPart, Chat, ChatMessage } from "../shared/types.ts";
import { _setBrokerClientForTest } from "../server/broker/client.ts";
import { pluginReadPolicy, reviewPluginRead, setPluginReadPolicy } from "../server/connectors/plugin-consent.ts";
import { registerDesktopReadConsentHooks } from "../server/connectors/health-consent.ts";
import { connectionRoutes } from "../server/routes/connections.ts";
import { _reloadFromDiskForTest, flushIfDirty, LOCAL_USER, resetUser, save, user } from "../server/store/db.ts";
import { modelCategoriesForSource } from "../server/store/model-context.ts";
import { DEFAULT_ELEVENLABS_VOICE, ELEVENLABS_SECRET_ID } from "../server/voice/elevenlabs.ts";
import { voiceRoutes } from "../server/voice/index.ts";
import { voiceReplyDetails } from "../src/features/voice/voiceReply.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

function makeChat(id: string, title = "Parity test chat"): Chat {
  return {
    id,
    title,
    projectId: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    model: null,
    pinned: false,
    memoryPaused: false,
    running: false,
    waiting: null,
    preview: "",
    privateSources: [],
  };
}

describe("Server & shared consent registry, voice reply details, Desktop Full Control, and ElevenLabs fallback fidelity", () => {
  it("enforces CONSENT_REGISTRY owner files and non-spoken permanent consent invariants", () => {
    for (const kind of Object.keys(CONSENT_REGISTRY) as ReusableConsentKind[]) {
      const spec = CONSENT_REGISTRY[kind];
      assert.ok(fs.existsSync(spec.settingsOwnerFile), `Missing owner file for ${kind}: ${spec.settingsOwnerFile}`);
      if (spec.scope === "permanent") {
        assert.equal(spec.voiceSpeechCanGrant, false, `Permanent consent ${kind} must forbid spoken grants`);
      }
    }

    for (const offerKind of Object.keys(REMEMBER_OFFER_UI) as RememberOffer["kind"][]) {
      assert.equal(REMEMBER_OFFER_UI[offerKind].voiceClickAllowed, true, `${offerKind} must allow voice click`);
      assert.equal(REMEMBER_OFFER_UI[offerKind].voiceSpeechAllowed, false, `${offerKind} must forbid voice speech`);
    }
  });

  it("derives all RememberOffer variants accurately from ApprovalPart payloads", () => {
    const samples: Record<RememberOffer["kind"], ApprovalPart> = {
      "account-read-auto": {
        type: "approval", id: "p-account", app: "gmail", kind: "read", title: "Read mail?",
        fields: [], canAlways: true, status: "pending", remember: { kind: "account-read-auto", app: "gmail" },
      },
      "attachment-storage": {
        type: "approval", id: "p-storage", app: "gmail", kind: "read", title: "Download attachment?",
        fields: [], canAlways: true, status: "pending", remember: { kind: "attachment-storage", app: "gmail" },
      },
      standing: {
        type: "approval",
        id: "p-standing",
        app: "gmail",
        kind: "send",
        title: "Send email",
        fields: [],
        canAlways: true,
        status: "pending",
        remember: { kind: "standing", app: "gmail" },
      },
      sensitive: {
        type: "approval",
        id: "p-sensitive",
        app: "gmail",
        kind: "send",
        title: "Send sensitive email",
        fields: [],
        canAlways: true,
        status: "pending",
        remember: {
          kind: "sensitive",
          app: "gmail",
          scopes: [{ effect: "sendMail", target: "alice@example.test" }],
        },
      },
      "disclosure-trust": {
        type: "approval",
        id: "p-disclosure",
        app: "gmail",
        kind: "read",
        reason: "read-disclosure",
        title: "Trust disclosure",
        fields: [],
        canAlways: true,
        status: "pending",
        remember: {
          kind: "disclosure-trust",
          target: { kind: "connection", app: "gmail", label: "Gmail" },
        },
      },
      "browser-site": {
        type: "approval", id: "p-site", app: "browser", kind: "send", title: "Enter text",
        fields: [], canAlways: true, status: "pending",
        remember: { kind: "browser-site", site: { origin: "https://portal.example.test", permission: "typing" } },
      },
      "web-scope": {
        type: "approval",
        id: "p-web",
        app: "web",
        kind: "read",
        title: "Open page",
        fields: [],
        canAlways: true,
        status: "pending",
        remember: {
          kind: "web-scope",
          primary: { kind: "page", value: "https://example.com/a" },
          alternatives: [{ kind: "domain", value: "https://example.com" }],
        },
      },
      "folder-write": {
        type: "approval",
        id: "p-folder",
        app: "local-files",
        kind: "write",
        title: "Update folder",
        fields: [],
        canAlways: true,
        status: "pending",
        remember: { kind: "folder-write", path: "/tmp/docs", scheduled: false },
      },
      "other-app-chat": {
        type: "approval",
        id: "p-other",
        app: "composio",
        kind: "read",
        title: "Use custom app",
        fields: [],
        canAlways: true,
        status: "pending",
        remember: {
          kind: "other-app-chat",
          target: { kind: "other-app", id: "linear", label: "Linear" },
        },
      },
      "health-read-auto": {
        type: "approval",
        id: "p-health",
        app: "garmin",
        kind: "share",
        title: "Share your Garmin health data in this chat?",
        fields: [],
        canAlways: true,
        status: "pending",
        remember: {
          kind: "health-read-auto",
          target: { provider: "garmin", label: "Garmin Connect" },
        },
      },
      "plugin-read-auto": {
        type: "approval",
        id: "p-plugin",
        app: "telegram",
        kind: "read",
        title: "Read Telegram messages?",
        fields: [],
        canAlways: true,
        status: "pending",
        remember: {
          kind: "plugin-read-auto",
          target: { pluginId: "telegram", policyKey: "readPolicy", label: "Telegram" },
        },
      },
      "model-disclosure": {
        type: "approval",
        id: "p-model",
        app: "model-provider",
        kind: "share",
        title: "Send private context to model",
        fields: [],
        canAlways: true,
        status: "pending",
        remember: { kind: "model-disclosure", scope: "sensitive" },
      },
    };

    for (const [expectedKind, part] of Object.entries(samples) as [RememberOffer["kind"], ApprovalPart][]) {
      assert.equal(deriveRememberOffer(part)?.kind, expectedKind);
    }
  });

  it("auto-opens voice reply details for suggested memories and keeps saved memories closed by default", () => {
    const suggestedMsg: ChatMessage = {
      id: "m-suggested",
      chatId: "c-mem",
      role: "assistant",
      text: "Done.",
      createdAt: Date.now(),
      parts: [
        {
          type: "memory",
          id: "mem-1",
          memoryId: "m-1",
          scope: "personal",
          text: "User likes concise summaries",
          status: "suggested",
        },
      ],
    };
    const savedMsg: ChatMessage = {
      id: "m-saved",
      chatId: "c-mem",
      role: "assistant",
      text: "Done.",
      createdAt: Date.now(),
      parts: [
        {
          type: "memory",
          id: "mem-2",
          memoryId: "m-2",
          scope: "personal",
          text: "User lives in Seattle",
          status: "saved",
        },
      ],
    };
    assert.deepEqual(voiceReplyDetails(suggestedMsg, false, () => true), { show: true, autoOpen: true });
    assert.deepEqual(voiceReplyDetails(savedMsg, false, () => true), { show: true, autoOpen: false });
  });

  it("emits key-unavailable, unverified-reply, and null fallback headers accurately in /api/voice", async (t) => {
    resetUser(LOCAL_USER);
    const prevBroker = _setBrokerClientForTest(null);
    t.after(() => {
      _setBrokerClientForTest(prevBroker);
      resetUser(LOCAL_USER);
    });

    // Case A: key-unavailable (broker inactive / vault lookup rejects)
    const state = user(LOCAL_USER);
    state.settings.voice = {
      ttsProvider: "elevenlabs",
      elevenLabsVoiceId: DEFAULT_ELEVENLABS_VOICE,
    };

    const statusRes = await voiceRoutes.request("/status");
    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as {
      provider: string;
      streaming?: boolean;
      fallbackReason?: string;
    };
    assert.notEqual(statusJson.provider, "elevenlabs");
    assert.notEqual(statusJson.streaming, true);
    assert.equal(statusJson.fallbackReason, "key-unavailable");

    const keyUnavailableRes = await voiceRoutes.request("/speak", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Hello there.", provider: "elevenlabs" }),
    });
    assert.equal(keyUnavailableRes.status, 204);
    assert.equal(keyUnavailableRes.headers.get("X-Voice-Provider"), "device");
    assert.equal(keyUnavailableRes.headers.get("X-Voice-Fallback-Reason"), "key-unavailable");

    // Case B: live broker with verified ElevenLabs key -> unverified-reply vs consent prompt (null header)
    const harness = startTestBroker({
      providerFetch: async (input) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        if (url.origin === "https://api.elevenlabs.io" && url.pathname === "/v1/voices") {
          return new Response(JSON.stringify({ voices: [] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("Not found", { status: 404 });
      },
    });
    t.after(() => harness.close());

    const enrollment = await harness.client.call<string>("voice.beginKeySetup");
    await harness.client.call("vault.setSecret", {
      id: ELEVENLABS_SECRET_ID,
      value: "sk_test_parity_key_1234567890",
      enrollment,
    });

    const chatId = "voice-fallback-chat";
    const messageId = "voice-fallback-msg";
    state.chats.push(makeChat(chatId));
    state.messages[chatId] = [
      {
        id: messageId,
        chatId,
        role: "assistant",
        text: "Verified spoken sentence.",
        createdAt: Date.now(),
        parts: [{ type: "text", id: "txt-1", text: "Verified spoken sentence." }],
      },
    ];

    const unverifiedRes = await voiceRoutes.request("/speak", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: "Sentence not in reply.",
        provider: "elevenlabs",
        chatId,
        messageId,
      }),
    });
    assert.equal(unverifiedRes.status, 204);
    assert.equal(unverifiedRes.headers.get("X-Voice-Provider"), "device");
    assert.equal(unverifiedRes.headers.get("X-Voice-Fallback-Reason"), "unverified-reply");

    const promptRes = await voiceRoutes.request("/speak", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: "Allow sending this email? Say Yes or No.",
        provider: "elevenlabs",
      }),
    });
    assert.equal(promptRes.status, 204);
    assert.equal(promptRes.headers.get("X-Voice-Provider"), "device");
    assert.equal(promptRes.headers.get("X-Voice-Fallback-Reason"), null);
  });

  it("retires old messaging and ride permissions on upgrade while preserving chat privacy and active plugins", t => {
    const state = resetUser(LOCAL_USER);
    t.after(() => resetUser(LOCAL_USER));
    const chat = makeChat("historical");
    chat.externalOrigin = "signal";
    chat.readGrants = ["plugin-read:signal:old", "plugin-read:uber:old", "plugin-read:telegram:valid"];
    state.chats.push(chat);
    for (const id of ["signal", "uber", "telegram"]) {
      state.enabledExtensions[id] = true;
      state.pluginSettings[id] = { enrollment: "fixture", readPolicy: "allow" };
    }
    state.settings.scheduledConnectors = { signal: true, uber: false, openbudget: true };
    save();
    flushIfDirty();
    _reloadFromDiskForTest();
    const reloaded = user(LOCAL_USER);
    for (const id of ["signal", "uber"]) {
      assert.equal(reloaded.enabledExtensions[id], undefined);
      assert.equal(reloaded.pluginSettings[id], undefined);
      assert.equal(reloaded.settings.scheduledConnectors?.[id], undefined);
      assert.deepEqual(modelCategoriesForSource(id), ["tools"]);
    }
    assert.equal(reloaded.enabledExtensions.telegram, true);
    assert.equal(reloaded.pluginSettings.telegram.enrollment, "fixture");
    assert.equal(reloaded.settings.scheduledConnectors?.openbudget, true);
    const savedChat = reloaded.chats.find(c => c.id === chat.id);
    assert.equal(savedChat?.externalOrigin, "signal");
    assert.deepEqual(savedChat?.readGrants, ["plugin-read:telegram:valid"]);
  });

  it("lists and revokes Telegram grants without disclosing the enrollment", async (t) => {
    const uid = LOCAL_USER;
    resetUser(uid);
    t.after(() => resetUser(uid));
    const state = user(uid);
    const chat = makeChat("messaging");
    state.chats.push(chat);
    const ctx = { userId: uid, chatId: chat.id, chatTitle: chat.title, memoryAllowed: false, projectId: null };
    const read = () => reviewPluginRead(ctx, "telegram", { title: "Read data", fields: [] });
    assert.throws(() => setPluginReadPolicy(uid, "telegram", "allow"), /connect/i);
    state.pluginSettings.telegram = { enrollment: "fixture-bot", readSince: 123 };
    assert.equal(read().outcome, "ask");
    setPluginReadPolicy(uid, "telegram", "chat");
    const review = read();
    assert.ok(review.outcome === "ask" && review.chatGrant);
    (chat.readGrants ??= []).push(review.chatGrant);
    assert.equal(read().outcome, "allow");
    const path = "/connections/chat-reads";
    const list = async () => (await (await connectionRoutes.request(path)).json()).connectorReads;
    const grants = await list();
    assert.equal(grants.length, 1);
    assert.doesNotMatch(JSON.stringify(grants), /fixture-bot/);
    const revoke = async (grantKey: string) => (await connectionRoutes.request(path, {
      method: "DELETE", headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "connector", chatId: chat.id, grantKey }),
    })).json();
    assert.equal(grants[0].appName, "Telegram");
    assert.deepEqual(await revoke(grants[0].grantKey), { ok: true });
    assert.equal(read().outcome, "ask");
    assert.deepEqual(await list(), []);
    setPluginReadPolicy(uid, "telegram", "allow");
    assert.equal(read().outcome, "allow");
    state.pluginSettings.telegram.enrollment = "replacement-enrollment";
    assert.equal(read().outcome, "ask");
    setPluginReadPolicy(uid, "telegram", "allow");
    state.pluginSettings.telegram.readSince = 456;
    assert.equal(pluginReadPolicy(uid, "telegram"), "each");
    assert.equal(read().outcome, "ask");
    assert.throws(() => setPluginReadPolicy(uid, "telegram", "allow", "investmentReadPolicy"));
  });

  it("lists and revokes Desktop Full Control grants via /connections/chat-reads", async (t) => {
    resetUser(LOCAL_USER);
    let grantedChatId: string | null = "desktop-fc-chat";
    const destination = "Anthropic (Claude)";
    const state = user(LOCAL_USER);
    state.chats.push(makeChat(grantedChatId, "Desktop task"));

    registerDesktopReadConsentHooks({
      list: () => [],
      revoke: () => false,
      listFullControl: () => (grantedChatId ? [{ chatId: grantedChatId, destination }] : []),
      revokeFullControl: (id) => {
        if (grantedChatId && id === grantedChatId) {
          grantedChatId = null;
          return true;
        }
        return false;
      },
    });
    t.after(() => {
      registerDesktopReadConsentHooks({
        list: () => [],
        revoke: () => false,
        listFullControl: () => [],
        revokeFullControl: () => false,
      });
      resetUser(LOCAL_USER);
    });

    const getRes = await connectionRoutes.request("/connections/chat-reads");
    assert.equal(getRes.status, 200);
    const listed = (await getRes.json()) as {
      desktopFullControl: Array<{ chatId: string; chatTitle: string; destination?: string }>;
    };
    assert.deepEqual(listed.desktopFullControl, [
      { chatId: "desktop-fc-chat", chatTitle: "Desktop task", destination },
    ]);

    const delRes = await connectionRoutes.request("/connections/chat-reads", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "desktop-full-control", chatId: "desktop-fc-chat" }),
    });
    assert.equal(delRes.status, 200);
    const delJson = (await delRes.json()) as { ok: boolean };
    assert.equal(delJson.ok, true);

    const afterRes = await connectionRoutes.request("/connections/chat-reads");
    assert.equal(afterRes.status, 200);
    const afterListed = (await afterRes.json()) as { desktopFullControl: unknown[] };
    assert.deepEqual(afterListed.desktopFullControl, []);
  });
});
