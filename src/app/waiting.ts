import { type ScheduledTask } from "@shared/types";
import { useApp } from "@/lib/store";

/** A task that stopped for a decision and has not had it yet. */
export const taskWaits = (task: ScheduledTask) => task.lastRunStatus === "needs-approval" && !task.stoppedFor?.savedConsent;

/** Everything waiting for the person, from data every page already has. Each decision is still made where it was asked. */
export function useWaiting() {
  const allChats = useApp(s => s.chats);
  const reviewChat = useApp(s => s.pendingPermission?.chatId);
  const schedules = useApp(s => s.schedules);
  const today = useApp(s => (s.today?.needsYou ?? 0) + (s.jobs?.needsYou ?? 0));
  const chats = allChats.filter(chat => chat.id === reviewChat || (chat.waiting && !chat.todayRunId));
  const tasks = schedules.filter(taskWaits);
  return { chats, tasks, today, count: chats.length + tasks.length + today };
}
