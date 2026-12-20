// Clean clickable indicators inside the main chat stream that open the collapsible
// right-hand Agent Activity panel focused on the corresponding message or live step.

import { cn, Dot } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { Activity, ChevronRight } from "lucide-react";
import { formatDurationMs, type MessagePartition } from "./activityModel";

export function WorkingTrigger({
  chatId,
  messageId,
  partition,
}: {
  chatId: string;
  messageId: string;
  partition: MessagePartition;
}) {
  const t = useT();
  const isOpen = useApp((s) => s.activityPanelOpen && !s.artifactId);
  const focused = useApp((s) => s.activityFocus?.messageId === messageId);

  const label =
    partition.activeStep?.kind === "thought"
      ? t("chat.activity.thinkingLive")
      : partition.latestStatusLabel
        ? t("chat.activity.workingWithStep", { step: partition.latestStatusLabel })
        : t("nav.working");

  const stepCount = partition.activityItems.length;

  return (
    <button
      type="button"
      aria-expanded={isOpen && focused}
      onClick={() =>
        useApp.getState().openActivityPanel({
          chatId,
          messageId,
          ...(partition.activeStep ? { stepId: partition.activeStep.id } : {}),
        })
      }
      className={cn(
        "group my-2 inline-flex max-w-full items-center gap-2 rounded-full border px-3 py-1.5 text-left text-xs transition-colors",
        isOpen && focused
          ? "border-accent/45 bg-accent-soft text-accent"
          : "border-line bg-surface text-ink-2 hover:border-line-strong hover:bg-hover hover:text-ink",
      )}
    >
      <Dot tone={partition.waitingCount > 0 ? "warn" : "accent"} pulse={partition.waitingCount === 0} />
      <span className="min-w-0 truncate font-medium">{label}</span>
      {stepCount > 0 && (
        <span className="shrink-0 text-[0.6875rem] text-ink-3 tabular-nums">
          · {t("chat.activity.stepsCount", { count: stepCount })}
        </span>
      )}
      <ChevronRight
        className="size-3.5 shrink-0 text-ink-3 transition-transform duration-150 group-hover:translate-x-0.5"
        aria-hidden
      />
    </button>
  );
}

export function CompletedActivityPill({
  chatId,
  messageId,
  partition,
}: {
  chatId: string;
  messageId: string;
  partition: MessagePartition;
}) {
  const t = useT();
  const isOpen = useApp((s) => s.activityPanelOpen && !s.artifactId);
  const focused = useApp((s) => s.activityFocus?.messageId === messageId);
  const durText = formatDurationMs(partition.totalDurationMs > 0 ? partition.totalDurationMs : undefined);
  const count = partition.activityItems.length;
  if (count === 0) return null;

  return (
    <button
      type="button"
      aria-expanded={isOpen && focused}
      onClick={() => useApp.getState().openActivityPanel({ chatId, messageId })}
      className={cn(
        "group inline-flex max-w-full items-center gap-1.5 rounded-full px-2 py-1 text-xs transition-colors",
        isOpen && focused
          ? "bg-accent-soft font-medium text-accent"
          : "text-ink-3 hover:bg-hover hover:text-ink-2",
      )}
    >
      {partition.errorCount > 0 ? (
        <Dot tone="bad" />
      ) : (
        <Activity className="size-3.5 shrink-0" aria-hidden />
      )}
      <span className="truncate tabular-nums">
        {t("chat.activity.stepsCount", { count })}
        {partition.errorCount > 0
          ? ` · ${t("chat.activity.failedCount", { count: partition.errorCount })}`
          : durText
            ? ` · ${durText}`
            : ""}
      </span>
      <ChevronRight className="size-3 shrink-0 transition-transform duration-150 group-hover:translate-x-0.5" aria-hidden />
    </button>
  );
}
