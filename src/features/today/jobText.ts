import type { InboxJobEntry } from "@shared/today-inbox";
import type { useT } from "@/lib/i18n";

export const jobTitle = (entry: InboxJobEntry, t: ReturnType<typeof useT>) =>
  entry.origin === "chat" && entry.title === "Weekly project update" ? t("job.weekly") : entry.title;

export const jobState = ({ occurrence: { state } }: InboxJobEntry, t: ReturnType<typeof useT>) =>
  t(state === "uncertain" ? "job.unknown" : `job.${state}`);
