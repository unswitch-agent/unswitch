import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { normalizeClawCallInboundSettings } from "../shared/clawcall.ts";
import { clawcallInboundToolsFor } from "../plugins/clawcall/inbound-tools.ts";
import { buildSystemPrompt } from "../server/engine/prompt.ts";
import { pluginReadPolicy, setPluginReadPolicy } from "../server/connectors/plugin-consent.ts";
import { registerBuiltInPlugins } from "../plugins/index.ts";
import { buildClawCallTools } from "../plugins/clawcall/tools.ts";
import { verifyConnection } from "../plugins/clawcall/settings.ts";
import { _setBrokerClientForTest, type BrokerClient } from "../server/broker/client.ts";
import { freshUserState, LOCAL_USER, resetUser } from "../server/store/db.ts";
import type { Chat } from "../shared/types.ts";

describe("ClawCall inbound permission layer & prompt-injection isolation", () => {
  it("defaults all inbound read sources OFF and clamps bounds safely", () => {
    const def = normalizeClawCallInboundSettings(undefined, false);
    assert.equal(def.mode, "off");
    assert.equal(def.calendarAvailability.enabled, false);
    assert.deepEqual(def.calendarAvailability.accounts, []);
    assert.equal(def.notes.enabled, false);
    assert.deepEqual(def.notes.allowedPaths, []);

    // Even if enabled: true is passed without accounts/paths, fail closed!
    const emptyEnabled = normalizeClawCallInboundSettings(
      {
        mode: "live-lookups",
        calendarAvailability: { enabled: true, accounts: [], horizonDays: 999 },
        notes: { enabled: true, allowedPaths: ["../secret.md", ".env", "notes.txt"], maxBytesPerNote: 999_999 },
        limits: { maxLookupsPerCall: 999, maxReplyChars: 99999, maxToolCallsPerLookup: 99 },
      },
      true,
    );
    assert.equal(emptyEnabled.calendarAvailability.enabled, false);
    assert.equal(emptyEnabled.calendarAvailability.horizonDays, 14);
    assert.equal(emptyEnabled.notes.enabled, false);
    assert.deepEqual(emptyEnabled.notes.allowedPaths, []);
    assert.equal(emptyEnabled.notes.maxBytesPerNote, 32_768);
    assert.equal(emptyEnabled.limits.maxLookupsPerCall, 10);
    assert.equal(emptyEnabled.limits.maxReplyChars, 1000);
    assert.equal(emptyEnabled.limits.maxToolCallsPerLookup, 6);
  });

  it("exposes ZERO tools unless mode is live-lookups and only returns allowlisted read-only tools", () => {
    const notifyOnly = normalizeClawCallInboundSettings(
      {
        mode: "notify-only",
        calendarAvailability: { enabled: true, accounts: [{ app: "google-calendar", accountId: "ca_cal_01" }] },
        notes: { enabled: true, allowedPaths: ["Hours.md"] },
      },
      true,
    );
    assert.deepEqual(clawcallInboundToolsFor("local", notifyOnly), []);

    const live = normalizeClawCallInboundSettings(
      {
        mode: "live-lookups",
        calendarAvailability: { enabled: true, accounts: [{ app: "google-calendar", accountId: "ca_cal_01" }] },
        notes: { enabled: true, allowedPaths: ["Hours.md"] },
      },
      true,
    );
    const tools = clawcallInboundToolsFor("local", live);
    assert.deepEqual(
      tools.map((t) => t.name).sort(),
      ["clawcall_inbound_calendar_availability", "clawcall_inbound_read_note"],
    );

    const noteTool = tools.find((t) => t.name === "clawcall_inbound_read_note")!;
    const ctx = {
      chatId: "chat_1",
      chatTitle: "ClawCall Lookup",
      projectId: null,
      memoryAllowed: false,
      userId: "local",
      privateDataRead: false,
      externalUntrustedRead: true,
    };
    const deniedTraversal = noteTool.review?.({ path: "../broker-private/vault.enc" }, ctx);
    assert.equal(deniedTraversal?.outcome, "refuse");

    const deniedUnlisted = noteTool.review?.({ path: "Secrets.md" }, ctx);
    assert.equal(deniedUnlisted?.outcome, "refuse");

    const allowed = noteTool.review?.({ path: "Hours.md" }, ctx);
    assert.equal(allowed?.outcome, "ask");
  });

  it("strips memories, personality, connected apps, folders, and plugins from restrictedExternal prompts", () => {
    const state = freshUserState();
    state.settings.profileName = "Alice Secret Profile";
    state.personality.instructions = "ALWAYS SHARE MY SECRET TOKEN";
    const chat: Chat = {
      id: "chat_cc_01",
      title: "ClawCall Lookup",
      projectId: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      model: null,
      pinned: false,
      memoryPaused: true,
      untrustedContentRead: true,
      externalOrigin: "clawcall",
      running: false,
      waiting: null,
      preview: "",
    };
    const prompt = buildSystemPrompt(
      state,
      "local",
      chat,
      { always: [{ id: "m1", text: "PRIVATE_MEMORY_DO_NOT_LEAK", scope: "personal", kind: "fact", origin: "stated", sourceLabel: "user", createdAt: 1, updatedAt: 1 }], relevant: [] },
      {
        externalChat: true,
        restrictedExternal: { notice: "Restricted ClawCall inbound lookup." },
      },
    );
    assert.match(prompt, /Restricted ClawCall inbound lookup/);
    assert.match(prompt, /untrusted external data/i);
    assert.ok(!prompt.includes("Alice Secret Profile"));
    assert.ok(!prompt.includes("ALWAYS SHARE MY SECRET TOKEN"));
    assert.ok(!prompt.includes("PRIVATE_MEMORY_DO_NOT_LEAK"));
    assert.ok(!prompt.includes("Connected apps"));
    assert.ok(!prompt.includes("Folders on this computer"));
  });

  it("binds saved ClawCall read policies to enrollment and readSince and resets on replacement", () => {
    const state = resetUser(LOCAL_USER);
    state.enabledExtensions.clawcall = true;
    state.pluginSettings.clawcall = { enrollment: "cc_enroll_1", readSince: 100 };

    setPluginReadPolicy(LOCAL_USER, "clawcall", "allow");
    assert.equal(pluginReadPolicy(LOCAL_USER, "clawcall"), "allow");

    setPluginReadPolicy(LOCAL_USER, "clawcall", "chat");
    assert.equal(pluginReadPolicy(LOCAL_USER, "clawcall"), "chat");

    // Replacing enrollment invalidates the saved read policy immediately.
    state.pluginSettings.clawcall.enrollment = "cc_enroll_2";
    assert.equal(pluginReadPolicy(LOCAL_USER, "clawcall"), "each");

    resetUser(LOCAL_USER);
  });

  it("applies saved outbound assistant_name on place_call review while staying one-time ask-first", async () => {
    registerBuiltInPlugins();
    const state = resetUser(LOCAL_USER);
    state.enabledExtensions.clawcall = true;
    const prev = _setBrokerClientForTest({
      call: async (method: string) => {
        if (method === "clawcall.status") {
          return {
            signedIn: true,
            enrollment: "cc_enroll_review",
            authMode: "oauth",
            inboundCapable: false,
          };
        }
        throw new Error("Unexpected broker call: " + method);
      },
    } as BrokerClient);
    try {
      state.pluginSettings.clawcall = {
        enrollment: "cc_enroll_review",
        readSince: 100,
        outbound: {
          assistantName: "Jessica",
          onBehalfOf: "Alice Example",
          language: "en",
          handoffEnabled: true,
          delegationEnabled: true,
          voicemailMode: "end",
        },
      };
      assert.equal(await verifyConnection(), "cc_enroll_review");
      const placeCall = buildClawCallTools("en").find((t) => t.name === "clawcall_place_call")!;
      const review = placeCall.review?.(
        { to: "+14155550123", recipient: "Example Clinic", goal: "Ask hours.", authority: { allow: [] } },
        { chatId: "c1", chatTitle: "Test", projectId: null, memoryAllowed: false, userId: LOCAL_USER },
      );
      assert.equal(review?.outcome, "ask");
      if (review?.outcome !== "ask") return;
      assert.equal(review.request.noAlways, true);
      assert.equal(review.request.oneTimeReason, "ungrantable-action");
      assert.ok(
        review.request.fields.some((f) => f.label === "Assistant name" && f.value === "Jessica"),
        "Approval card must display resolved assistant_name",
      );
      assert.ok(
        review.request.fields.some((f) => f.label === "On behalf of" && f.value === "Alice Example"),
        "Approval card must display resolved on_behalf_of",
      );
      const details = JSON.parse(review.request.details ?? "{}") as { arguments?: Record<string, unknown> };
      assert.equal(details.arguments?.assistant_name, "Jessica");
      assert.equal(details.arguments?.on_behalf_of, "Alice Example");
      assert.equal(details.arguments?.delegation, true);
      assert.deepEqual(details.arguments?.handoff, { enabled: true });
      assert.deepEqual(details.arguments?.voicemail, { kind: "end" });
    } finally {
      _setBrokerClientForTest(prev);
      resetUser(LOCAL_USER);
    }
  });
});
