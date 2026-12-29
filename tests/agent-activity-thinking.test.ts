import assert from "node:assert/strict";
import { it } from "node:test";
import { LIVE_DELEGATE_DISPLAY_NAME, LIVE_DELEGATE_MODEL } from "../server/desktop/live-models.ts";
import { RunSession } from "../server/engine/session.ts";
import { sanitizeMessagesForChat } from "../server/store/data-transfer-sanitize.ts";
import { LOCAL_USER, user } from "../server/store/db.ts";
import { BROWSER_TAB_CRASHED } from "../shared/browser-navigation.ts";
import type { Chat, ThinkingPart } from "../shared/types.ts";

function makeChat(id: string): Chat {
  return {
    id,
    title: "Thinking fixture",
    projectId: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    model: null,
    pinned: false,
    memoryPaused: false,
    running: false,
    waiting: null,
    preview: "",
  };
}

it("RunSession captures thinkingDelta, endThinking, tool timestamps, discardActiveThinking, and suppresses liveDelegation thinking", () => {
  const state = user(LOCAL_USER);
  const chat = makeChat("chat-thinking-1");
  state.chats.push(chat);
  state.messages[chat.id] = [];

  const session = new RunSession(LOCAL_USER, chat, { provider: "google", id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" }, []);
  session.begin();

  // Leading whitespace-only thinking delta is ignored.
  session.thinkingDelta("   \n  ");
  assert.equal((session.current.parts ?? []).filter((p) => p.type === "thinking").length, 0);

  // Stream thinking deltas, then transition to toolStarted.
  session.thinkingDelta("**Plan**\n");
  session.thinkingDelta("Check accounts first.");
  const thinkingPart = session.current.parts?.find((p): p is ThinkingPart => p.type === "thinking");
  assert.ok(thinkingPart);
  assert.equal(thinkingPart.status, "streaming");
  assert.equal(thinkingPart.text, "**Plan**\nCheck accounts first.");

  session.toolStarted("call-1", "test_tool", { q: "acme" }, "Checking accounts");
  assert.equal(thinkingPart.status, "done");
  assert.equal(typeof thinkingPart.durationMs, "number");

  const activityPart = session.current.parts?.find((p) => p.type === "activity");
  assert.ok(activityPart && activityPart.type === "activity");
  assert.equal(typeof activityPart.startedAt, "number");

  session.toolFinished("call-1", "test_tool", { text: "ok", isError: false, durationMs: 42 });
  assert.equal(typeof activityPart.completedAt, "number");

  // The card shows a whole error of ordinary length, and marks where a longer one was cut.
  const failed = (id: string, text: string) => {
    session.toolStarted(id, "test_tool", {}, "Checking accounts");
    session.toolFinished(id, "test_tool", { text, isError: true, durationMs: 1 });
    const part = session.current.parts?.findLast(p => p.type === "activity");
    return part?.type === "activity" ? part.summary : undefined;
  };
  assert.equal(failed("call-2", BROWSER_TAB_CRASHED), BROWSER_TAB_CRASHED);
  assert.equal(failed("call-3", "word ".repeat(60)), "word ".repeat(43) + "word…");

  // discardActiveThinking removes an in-flight thinking block on retry.
  session.thinkingDelta("Temporary retry reasoning");
  const beforeDiscard = (session.current.parts ?? []).filter((p) => p.type === "thinking").length;
  assert.equal(beforeDiscard, 2);
  session.discardActiveThinking();
  assert.equal((session.current.parts ?? []).filter((p) => p.type === "thinking").length, 1);

  // finish() finalizes any still-streaming thinking part.
  session.thinkingDelta("Final synthesis");
  session.finish("done");
  for (const p of session.current.parts ?? []) {
    if (p.type === "thinking") assert.equal(p.status, "done");
  }

  // Live delegation must never persist thinking text.
  const liveChat = makeChat("chat-live-thinking");
  state.chats.push(liveChat);
  state.messages[liveChat.id] = [];
  const liveSession = new RunSession(
    LOCAL_USER,
    liveChat,
    { ...LIVE_DELEGATE_MODEL, name: LIVE_DELEGATE_DISPLAY_NAME },
    [],
    { liveDelegation: { task: "Check screen" } },
  );
  liveSession.begin();
  liveSession.thinkingDelta("Private delegate thought");
  assert.equal((liveSession.current.parts ?? []).filter((p) => p.type === "thinking").length, 0);
});

it("sanitizeMessagesForChat round-trips thinking and activity timestamps", () => {
  const sanitized = sanitizeMessagesForChat(
    [
      {
        id: "m-1",
        role: "assistant",
        createdAt: 1000,
        status: "streaming",
        parts: [
          { type: "thinking", id: "th-1", text: "Reasoning body", title: "Plan", createdAt: 1001, durationMs: 250, status: "streaming" },
          { type: "thinking", id: "th-empty", text: "   ", status: "done" },
          { type: "activity", id: "a-1", tool: "openbudget_list_accounts", label: "Accounts", status: "done", startedAt: 2000, completedAt: 2500 },
        ],
      },
    ],
    "c-1",
    new Map(),
    new Map(),
    new Set(),
  );

  assert.equal(sanitized[0]?.status, "stopped");
  assert.equal(sanitized[0]?.parts?.length, 2);
  const sThought = sanitized[0]?.parts?.[0];
  assert.ok(sThought && sThought.type === "thinking");
  assert.equal(sThought.status, "done");
  assert.equal(sThought.title, "Plan");
  assert.equal(sThought.durationMs, 250);
  const sActivity = sanitized[0]?.parts?.[1];
  assert.ok(sActivity && sActivity.type === "activity");
  assert.equal(sActivity.startedAt, 2000);
  assert.equal(sActivity.completedAt, 2500);
});
