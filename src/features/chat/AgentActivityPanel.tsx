// Collapsible right-hand Agent Activity panel showing formatted thoughts, tool calls,
// goals/schedules, and contextual deep links across Unswitch.

import { weeklyDraft } from "@shared/weekly-draft";
import { apiRequest } from "@/lib/api";
import { useNavigate } from "react-router";
import { cn, IconButton } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import type { Chat, ChatMessage } from "@shared/types";
import { Activity, ArrowRightToLine } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { resolveActivityLinks, type ActivityLinkLabels } from "./activityLinks";
import { buildConversationActivity, type ActivityFilter } from "./activityModel";
import { ActivityStepCard } from "./ActivityStepCard";
import { RouteBudgetCard } from "./RouteBudgetCard";
import { useActivityPanelEffects } from "./useActivityPanel";

export function AgentActivityPanel({
  chat,
  messages,
  open,
  onClose,
  overlay = false,
}: {
  chat: Chat | undefined;
  messages: readonly ChatMessage[];
  open: boolean;
  onClose: () => void;
  /** Always lies over the page, for a chat too narrow to share its width. */
  overlay?: boolean;
}) {
  const t = useT();
  const navigate = useNavigate();
  const memoryOn = useApp(s => s.settings.memoryEnabled);
  const [saving,setSaving] = useState(false);
  const [saveError,setSaveError] = useState("");
  const projects = useApp((s) => s.projects);
  const artifacts = useApp((s) => s.artifacts);
  const chats = useApp((s) => s.chats);
  const todayEnabled = useApp((s) => Boolean(s.today?.enabled));
  const notesDisabled = useApp((s) => s.settings.notes?.provider === "notion");
  const focus = useApp((s) => s.activityFocus);
  const [filter, setFilter] = useState<ActivityFilter>("all");
  const scrollerRef = useRef<HTMLDivElement | null>(null);

  const activity = useMemo(() => buildConversationActivity(messages), [messages]);
  const isRunning = Boolean(chat?.running) || activity.state === "running";

  const { highlightedId } = useActivityPanelEffects({
    open,
    onClose,
    focus,
    chatId: chat?.id,
    scrollerRef,
    isRunning,
    itemCount: activity.counts.all,
  });

  if (!open) return null;

  const linkLabels: ActivityLinkLabels = {
    today: t("nav.today"),
    files: t("nav.files"),
    notes: t("nav.notes"),
    memory: t("nav.memory"),
    memoryMap: t("memory.tab.map"),
    schedules: t("nav.schedules"),
    connections: t("nav.connections"),
    skills: t("nav.skills"),
  };

  const stateLabel =
    activity.state === "running"
      ? t("chat.activity.statusRunning")
      : activity.state === "waiting"
        ? t("chat.activity.statusWaiting")
        : activity.state === "error"
          ? t("chat.activity.statusError")
          : t("chat.activity.statusDone");

  const filterTabs: { id: ActivityFilter; label: string; count: number }[] = [
    { id: "all", label: t("chat.activity.filterAll"), count: activity.counts.all },
    { id: "thought", label: t("chat.activity.filterThoughts"), count: activity.counts.thought },
    { id: "tool", label: t("chat.activity.filterTools"), count: activity.counts.tool },
    { id: "goal", label: t("chat.activity.filterGoals"), count: activity.counts.goal },
  ];

  const visibleTurns = activity.turns
    .map((turn) => ({
      ...turn,
      siblingTools: new Set(
        turn.items.flatMap((it) => (it.kind === "thought" ? [] : [it.part.tool])),
      ),
      items: filter === "all" ? turn.items : turn.items.filter((item) => item.kind === filter),
    }))
    .filter((turn) => turn.items.length > 0);

  const flattenedCount = visibleTurns.reduce((sum, turn) => sum + turn.items.length, 0);
  const closeOnMobile = () => {
    if (typeof window !== "undefined" && window.innerWidth < 1024) onClose();
  };
  const draft = messages.at(-1);
  const latestRouteMsg = [...messages].reverse().find((m) => m.role === "assistant" && (m.routeDecision || m.costBreakdown));
  const usedLearned = messages.flatMap((m) => m.learnedProceduresUsed ?? []);

  return (
    <>
      <button
        type="button"
        aria-hidden
        tabIndex={-1}
        onClick={onClose}
        className={cn("fixed inset-0 z-20 animate-fade bg-scrim", !overlay && "lg:hidden")}
      />
      <aside
        aria-label={t("chat.activity.title")}
        className={cn("safe-t safe-b fixed inset-y-0 right-0 z-30 flex w-full animate-fade flex-col bg-bg/98 sm:w-[25rem] sm:border-l sm:border-line sm:shadow-overlay",
          !overlay && "lg:static lg:z-auto lg:w-[23rem] lg:shrink-0 lg:bg-sunken/35 lg:pt-0 lg:pb-0 lg:shadow-none xl:w-[26rem]")}
      >
        <header className="flex h-14 shrink-0 items-center gap-2.5 border-b border-line bg-surface/85 px-3.5">
          <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-accent-soft text-accent" aria-hidden>
            <Activity className="size-4" strokeWidth={2} />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-sm font-semibold text-ink">{t("chat.activity.title")}</h2>
            <p className="truncate text-[0.6875rem] text-ink-3">
              {t("chat.activity.stepsCount", { count: activity.counts.all })} · {stateLabel}
            </p>
          </div>
          <IconButton label={t("chat.activity.hidePanel")} size="sm" onClick={onClose}>
            <ArrowRightToLine className="size-4" />
          </IconButton>
        </header>

        <div
          role="tablist"
          aria-label={t("chat.activity.title")}
          className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-line/80 bg-surface/65 px-3 py-2 no-scrollbar"
        >
          {filterTabs.map((tab) => {
            const active = filter === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setFilter(tab.id)}
                className={cn(
                  "inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium transition-colors",
                  active
                    ? "bg-pressed text-ink"
                    : "text-ink-3 hover:bg-hover hover:text-ink-2",
                )}
              >
                <span>{tab.label}</span>
                {tab.id !== "all" && tab.count > 0 && (
                  <span className="text-[0.6875rem] text-ink-3 tabular-nums">{tab.count}</span>
                )}
              </button>
            );
          })}
        </div>

        <div
          ref={scrollerRef}
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3.5 py-3.5"
        >
          {chat && draft && weeklyDraft(draft) && !isRunning && !chat.temporary &&
            !chat.externalOrigin && !chat.todayRunId && !chat.scheduledTaskId && (
            <div className="mb-3 text-sm">
              <button className="rounded-lg border border-line px-3 py-2" disabled={saving} onClick={async () => {
                setSaving(true);
                try {
                  await apiRequest("POST","/jobs/private-draft",{chatId:chat.id,messageId:draft.id});
                  navigate("/today");
                } catch (error) {
                  setSaveError(error instanceof Error ? error.message : t("nav.today"));
                } finally { setSaving(false); }
              }}>{t("chat.activity.reviewToday")}</button>
              {memoryOn && !chat.memoryPaused && <button className="rounded-lg border border-line px-3 py-2" disabled={saving} onClick={async () => {
                setSaving(true);
                try {
                  await apiRequest("POST","/learning/candidates/from-turn",{chatId:chat.id,messageId:draft.id,title:"Weekly project update"});
                  navigate("/skills");
                } catch (error) {
                  setSaveError(error instanceof Error ? error.message : t("chat.activity.saveWorkflow"));
                } finally { setSaving(false); }
              }}>{t("chat.activity.saveWorkflow")}</button>}
              {saveError && <p role="alert">{saveError}</p>}
            </div>
          )}
          {(latestRouteMsg?.routeDecision || latestRouteMsg?.costBreakdown || usedLearned.length > 0) && (
            <div className="mb-3 space-y-2">
              {usedLearned.map((lp) => (
                <div key={`${lp.id}_v${lp.version}`} className="rounded-xl border border-line bg-surface px-2.5 py-2 text-xs">
                  <div className="font-medium text-ink">
                    {t("route.using",{title:lp.title,version:lp.version})}
                  </div>
                  <div className="text-[0.6875rem] text-ink-3">{lp.why}</div>
                </div>
              ))}
              <RouteBudgetCard
                routeDecision={latestRouteMsg?.routeDecision}
                costBreakdown={latestRouteMsg?.costBreakdown}
                onDisableAutoRouting={() => {
                  const store = useApp.getState();
                  const routing = store.settings.routing;
                  if (routing?.autoRoutingEnabled) void store.patchSettings({routing:{...routing,autoRoutingEnabled:false}});
                }}
                onPinRoute={chat && !chat.running && !chat.pinnedRoute && latestRouteMsg?.routeDecision ? () => {
                  void apiRequest("PATCH",`/chats/${chat.id}`,{pinnedRoute:latestRouteMsg.routeDecision?.selected})
                    .catch(() => useApp.getState().toast(t("common.tryAgain"),"bad"));
                } : undefined}
              />
            </div>
          )}
          {flattenedCount === 0 ? (
            <div className="flex flex-col items-center justify-center px-4 py-16 text-center">
              <span className="grid size-10 place-items-center rounded-2xl bg-sunken text-ink-3" aria-hidden>
                <Activity className="size-5" />
              </span>
              <p className="mt-3 text-sm font-medium text-ink">{t("chat.activity.emptyTitle")}</p>
              <p className="mt-1 max-w-[16rem] text-xs leading-relaxed text-ink-3">
                {filter === "all" ? t("chat.activity.emptyBody") : t("chat.activity.emptyFilter")}
              </p>
            </div>
          ) : (
            visibleTurns.map((turn, turnIdx) => {
              const linkCtx = {
                chat,
                projects,
                artifacts,
                chats,
                todayEnabled,
                notesDisabled,
                siblingTools: turn.siblingTools,
              };
              const showDivider = visibleTurns.length > 1;
              return (
                <section
                  key={turn.messageId}
                  data-activity-message={turn.messageId}
                  aria-label={t("chat.activity.turnLabel", { n: turn.turnIndex })}
                  className={cn(turnIdx > 0 && "mt-2 border-t border-line/70 pt-3")}
                >
                  {showDivider && (
                    <div className="mb-2.5 flex items-center gap-2 text-[0.6875rem] text-ink-3">
                      <span className="shrink-0 font-semibold uppercase tracking-[0.04em]">
                        {t("chat.activity.turnLabel", { n: turn.turnIndex })}
                      </span>
                      {turn.promptPreview && (
                        <span className="min-w-0 truncate">{turn.promptPreview}</span>
                      )}
                    </div>
                  )}
                  {turn.items.map((item, idx) => (
                    <ActivityStepCard
                      key={item.id}
                      item={item}
                      links={resolveActivityLinks(item, linkCtx, linkLabels)}
                      isLast={idx === turn.items.length - 1}
                      highlighted={highlightedId === item.id || highlightedId === turn.messageId}
                      onNavigate={closeOnMobile}
                    />
                  ))}
                </section>
              );
            })
          )}
        </div>
      </aside>
    </>
  );
}
