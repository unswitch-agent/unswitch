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
import { memo, useCallback, useMemo, useRef, useState } from "react";
import type { ActivityLinkContext, ActivityLinkLabels } from "./activityLinks";
import { buildConversationActivity, type ActivityFilter, type ConversationActivityTurn } from "./activityModel";
import { ActivityStepCard } from "./ActivityStepCard";
import { RouteBudgetCard } from "./RouteBudgetCard";
import { useActivityPanelEffects } from "./useActivityPanel";

/** The steps of one reply. A reply that is finished is not drawn again while a later one streams. */
const ActivityTurn = memo(function ActivityTurn({ items, messageId, turnIndex, promptPreview, filter, first, showDivider, linked, linkLabels, highlightedId, onNavigate }:
  Pick<ConversationActivityTurn, "items" | "messageId" | "turnIndex" | "promptPreview"> & {
    filter: ActivityFilter;
    first: boolean;
    showDivider: boolean;
    linked: Omit<ActivityLinkContext, "siblingTools">;
    linkLabels: ActivityLinkLabels;
    highlightedId: string | null;
    onNavigate: () => void;
  }) {
  const t = useT();
  // As text, so a new piece of the same reply does not count as a change.
  const tools = items.flatMap((item) => (item.kind === "thought" ? [] : [item.part.tool])).join("\n");
  const linkContext = useMemo(() => ({ ...linked, siblingTools: new Set(tools ? tools.split("\n") : []) }), [linked, tools]);
  const shown = filter === "all" ? items : items.filter((item) => item.kind === filter);
  return (
    <section
      data-activity-message={messageId}
      aria-label={t("chat.activity.turnLabel", { n: turnIndex })}
      className={cn(!first && "mt-2 border-t border-line/70 pt-3")}
    >
      {showDivider && (
        <div className="mb-2.5 flex items-center gap-2 text-[0.75rem] text-ink-3">
          <span className="shrink-0 font-semibold">
            {t("chat.activity.turnLabel", { n: turnIndex })}
          </span>
          {promptPreview && (
            <span className="min-w-0 truncate">{promptPreview}</span>
          )}
        </div>
      )}
      {shown.map((item, idx) => (
        <ActivityStepCard
          key={item.id}
          item={item}
          linkContext={linkContext}
          linkLabels={linkLabels}
          isLast={idx === shown.length - 1}
          highlighted={highlightedId === item.id || highlightedId === messageId}
          onNavigate={onNavigate}
        />
      ))}
    </section>
  );
});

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

  const linked = useMemo(() => ({ chat, projects, artifacts, chats, todayEnabled }), [chat, projects, artifacts, chats, todayEnabled]);
  const linkLabels = useMemo<ActivityLinkLabels>(() => ({
    today: t("nav.today"),
    files: t("nav.files"),
    notes: t("nav.notes"),
    memory: t("nav.memory"),
    memoryMap: t("memory.tab.map"),
    schedules: t("nav.schedules"),
    tile: t("tile.keep.open"),
    start: t("nav.start"),
    connections: t("nav.connections"),
    skills: t("nav.skills"),
  }), [t]);
  const close = useRef(onClose);
  close.current = onClose;
  const closeOnMobile = useCallback(() => {
    if (window.innerWidth < 1024) close.current();
  }, []);

  if (!open) return null;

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

  const visibleTurns = filter === "all" ? activity.turns
    : activity.turns.filter((turn) => turn.items.some((item) => item.kind === filter));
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
        className={cn("side-panel safe-t safe-b fixed inset-y-0 right-0 z-30 flex w-full animate-fade flex-col bg-bg sm:w-[25rem] sm:border-l sm:border-line sm:shadow-overlay",
          !overlay && "lg:static lg:z-auto lg:w-[23rem] lg:shrink-0 lg:bg-sunken/35 lg:pt-0 lg:pb-0 lg:shadow-none xl:w-[26rem]")}
      >
        <header className="flex h-14 shrink-0 items-center gap-2.5 px-3.5">
          <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-accent-soft text-accent" aria-hidden>
            <Activity className="size-4" strokeWidth={2} />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="truncate font-display text-[1.3125rem] text-ink">{t("chat.activity.title")}</h2>
            <p className="truncate text-[0.75rem] text-ink-3">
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
          className="flex shrink-0 items-center gap-1 overflow-x-auto px-3 pb-2 no-scrollbar"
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
                  "inline-flex shrink-0 items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                  active
                    ? "bg-pressed text-ink"
                    : "text-ink-3 hover:bg-hover hover:text-ink-2",
                )}
              >
                <span>{tab.label}</span>
                {tab.id !== "all" && tab.count > 0 && (
                  <span className="text-[0.75rem] text-ink-3 tabular-nums">{tab.count}</span>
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
                <div key={`${lp.id}_v${lp.version}`} className="rounded-md bg-surface px-2.5 py-2 text-xs">
                  <div className="font-medium text-ink">
                    {t("route.using",{title:lp.title,version:lp.version})}
                  </div>
                  <div className="text-[0.75rem] text-ink-3">{lp.why}</div>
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
          {visibleTurns.length === 0 ? (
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
            visibleTurns.map((turn, turnIdx) => (
              <ActivityTurn
                key={turn.messageId}
                items={turn.items}
                messageId={turn.messageId}
                turnIndex={turn.turnIndex}
                promptPreview={turn.promptPreview}
                filter={filter}
                first={turnIdx === 0}
                showDivider={visibleTurns.length > 1}
                linked={linked}
                linkLabels={linkLabels}
                highlightedId={highlightedId}
                onNavigate={closeOnMobile}
              />
            ))
          )}
        </div>
      </aside>
    </>
  );
}
