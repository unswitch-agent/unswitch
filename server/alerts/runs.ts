// Notifications for turns that end: a finished reply, and a scheduled task that stopped. Apart from index.ts, which the engine itself uses.
import { onRunCompleted } from "../engine/run.ts";
import { findChat, user } from "../store/db.ts";
import { raiseAlert } from "./index.ts";

onRunCompleted(({ userId, chatId, status, stoppedFor }) => {
  const chat = findChat(user(userId), chatId);
  if (!chat || chat.todayRunId) return;
  if (chat.scheduledTaskId) {
    if (stoppedFor || status === "error") raiseAlert(userId, "task", `/chat/${chatId}`);
  } else if (status === "done" && !chat.externalOrigin) raiseAlert(userId, "reply", `/chat/${chatId}`);
});
