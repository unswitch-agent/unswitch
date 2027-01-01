// Notifications for turns that end: a finished reply, and a scheduled task that stopped. Apart from index.ts, which the engine itself uses.
import { onRunCompleted } from "../engine/run.ts";
import { isFollowUp } from "../../shared/chat.ts";
import { findChat, user } from "../store/db.ts";
import { raiseAlert } from "./index.ts";

onRunCompleted(({ userId, chatId, status, stoppedFor, again }) => {
  const state = user(userId);
  const chat = findChat(state, chatId);
  if (!chat || chat.todayRunId) return;
  // Only an automatic run stops for a permission. A message typed into the task's chat afterwards gets a reply like any other.
  if (chat.scheduledTaskId && (stoppedFor || !isFollowUp(state.messages[chatId] ?? []))) {
    if (!again && (stoppedFor || status === "error")) raiseAlert(userId, "task", `/chat/${chatId}`);
  } else if (status === "done" && !chat.externalOrigin) raiseAlert(userId, "reply", `/chat/${chatId}`);
});
