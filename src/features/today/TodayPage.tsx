import { useState, type ReactNode } from "react";
import { Link } from "react-router";
import { ArrowUpRight, CalendarClock, Check, CircleCheck, Square, Volume2, Headphones, MessageCircle, Pause, Play, Plus, RefreshCw, SlidersHorizontal, Sun, Target, TriangleAlert } from "lucide-react";
import type { TodayItem, TodayItemCommand, TodayRun, TodayView } from "@shared/types";
import { Button, buttonClass, Card, cn, Dot, Notice, Page, Select, Spinner, StatusPill } from "@/design/ui";
import { useLocale, useT, type MessageKey } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { api } from "@/lib/api";
import { useCopyFeedback } from "@/lib/useCopyFeedback";
import { canReviewGoal, useToday, type TodayActions } from "./useToday";
import { TodaySetup } from "./TodaySettings";
import { GoalCard, NewGoal } from "./Goals";
import { useBriefPlayer } from "./useBriefPlayer";

const time = (ts: number, locale: string) =>
  new Date(ts).toLocaleString(locale, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

const runState = {
  running: "schedules.status.running",
  done: "schedules.status.ok",
  stopped: "today.stopped",
  error: "schedules.status.error",
  "needs-approval": "schedules.status.needsApproval",
} satisfies Record<TodayRun["status"], MessageKey>;

function ActivityLog({ runs }: { runs: TodayRun[] }) {
  const t = useT();
  const locale = useLocale();
  const projects = useApp(s => s.projects);
  return (
    <details className="group border-t border-line pt-4">
      <summary className="cursor-pointer text-sm font-medium text-ink-2">{t("today.activity")}</summary>
      <ol className="mt-2 divide-y divide-line">
        {runs.map(r => {
          const project = projects.find(p => p.id === r.projectId);
          return <li key={r.id} className="py-3 text-sm [overflow-wrap:anywhere]">
            <Link to={`/chat/${r.chatId}`} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 hover:text-accent">
              <span className="inline-flex min-w-0 items-center gap-1 font-medium">{t(`today.run.${r.kind}`)}{project && ` · ${project.name}`}<ArrowUpRight className="size-4 shrink-0" /></span>
              <span className="text-xs text-ink-3">{time(r.startedAt, locale)} · {t(runState[r.status])}</span>
            </Link>
            {(r.tokens || r.cost) ? <p className="mt-1 text-xs text-ink-3">
              {t("chat.usageTokens", { tokens: (r.tokens ?? 0).toLocaleString(locale) })}
              {!!r.cost && ` · ${r.cost.toLocaleString(locale, { style: "currency", currency: "USD", maximumFractionDigits: 4 })}`}
            </p> : null}
            {r.error && <p className="mt-1 text-sm text-bad">{r.error}</p>}
          </li>;
        })}
      </ol>
    </details>
  );
}

function ItemCard({ item, actions, listen, reviewable }: {
  item: TodayItem; actions: TodayActions; listen?: ReactNode; reviewable: boolean;
}) {
  const t = useT();
  const locale = useLocale();
  const project = useApp(s => s.projects.find(p => p.id === item.projectId));
  const podcast = useApp(s => s.plugins.some(p => p.id === "podcast" && p.state === "ready"));
  const { copy, copied } = useCopyFeedback();
  const brief = item.kind === "brief";
  const attention = item.kind === "attention";
  const snoozed = (item.snoozedUntil ?? 0) > actions.now;
  const closed = snoozed || item.status !== "open";
  const send = (command: TodayItemCommand, until?: number) => actions.change(() => api.updateTodayItem(item.id, command, actions.revision, until));
  return (
    <Card className={cn("space-y-3 p-4 text-sm [overflow-wrap:anywhere] sm:p-5",
      brief && !closed && "border-accent-line bg-gradient-to-br from-accent-soft to-surface sm:p-6")}>
      <div className="flex flex-wrap items-center gap-2 text-xs text-ink-3">
        {brief && <Sun className="size-4 text-accent" aria-hidden />}
        {attention && <TriangleAlert className="size-4 text-warn" aria-hidden />}
        {!item.read && !closed && <Dot tone="accent" />}
        <span className="font-medium">{t(`today.item.${item.kind}`)}</span>
        {project && <span>· {project.name}</span>}
        {item.dueAt && <span className="font-medium text-ink">{time(item.dueAt, locale)}</span>}
        {!item.dueAt && <span>{time(item.createdAt, locale)}</span>}
        {snoozed && item.snoozedUntil && <span>{t("today.until", { time: time(item.snoozedUntil, locale) })}</span>}
      </div>
      <div>
        <h3 className={brief ? "font-display text-xl leading-tight text-ink sm:text-2xl" : "text-base font-semibold text-ink"}>{item.title}</h3>
        <p className="mt-1.5 leading-relaxed whitespace-pre-wrap text-ink-2">{item.detail}</p>
      </div>
      {item.draft && <details className="rounded-xl bg-sunken p-3">
        <summary className="cursor-pointer font-medium">{t("today.draft")}</summary>
        <div className="mt-3 space-y-2">
          <p className="whitespace-pre-wrap text-ink-2">{item.draft}</p>
          <Button size="sm" onClick={async () => {
            if (item.draft && !await copy(item.draft)) useApp.getState().toast(t("chat.copyBlocked"), "bad");
          }}>{copied ? t("common.copied") : t("common.copy")}</Button>
        </div>
      </details>}
      {item.sources.length > 0 && (
        <details className="text-xs text-ink-3">
          <summary className="cursor-pointer hover:text-ink">{t("today.sources")} ({item.sources.length})</summary>
          <ul className="mt-1 divide-y divide-line">
            {item.sources.map(source => <li key={source.id}>
              <Link className="inline-flex max-w-full items-center gap-1 py-2 font-medium text-accent hover:underline" to={`/chat/${source.chatId}`}>
                {source.label}<ArrowUpRight className="size-3 shrink-0" />
              </Link>
            </li>)}
          </ul>
        </details>
      )}
      {attention && !closed && reviewable && <p className="text-xs text-ink-3">{t("today.reviewHint")}</p>}
      <div className="flex flex-wrap items-center gap-2">
        {closed ? <Button size="sm" disabled={actions.busy} onClick={() => send("restore")}>{t("today.restore")}</Button> : <>
          {attention && reviewable && <Button size="sm" variant="soft" disabled={actions.busy} onClick={() => send("review")}>{t("today.reviewChat")}</Button>}
          {!attention && <Button size="sm" variant="soft" disabled={actions.busy} onClick={() => send("discuss")} icon={<MessageCircle className="size-3.5" />}>{t("today.discuss")}</Button>}
          {listen}
          {brief && podcast && <Button size="sm" disabled={actions.busy} onClick={() => send("podcast")} icon={<Headphones className="size-3.5" />}>{t("today.podcast")}</Button>}
          {!item.read && <Button size="sm" variant="ghost" disabled={actions.busy} onClick={() => send("read")}>{t("today.read")}</Button>}
          {!brief && item.kind !== "completed" && <>
            <Button size="sm" variant="ghost" disabled={actions.busy} onClick={() => send("done")} icon={<Check className="size-3.5" />}>{t("common.done")}</Button>
            <Button size="sm" variant="ghost" disabled={actions.busy} onClick={() => send("snooze", Date.now() + 3_600_000)}>{t("today.snooze")}</Button>
          </>}
          <Button size="sm" variant="ghost" disabled={actions.busy} onClick={() => send("dismiss")}>{t("common.dismiss")}</Button>
        </>}
        {(closed || attention || !item.sources.length) && <Link to={`/chat/${item.chatId}`} className="px-1 py-1 text-xs font-medium text-accent hover:underline">{t("today.history")}</Link>}
      </div>
    </Card>
  );
}

function Section({ icon, title, empty, children }: { icon: ReactNode; title: string; empty: string; children: ReactNode[] }) {
  return (
    <section>
      <h2 className="mb-3 flex items-center gap-2 text-base font-semibold">{icon}{title}
        {children.length > 0 && <span className="text-xs font-medium text-ink-3">{children.length}</span>}
      </h2>
      {children.length ? <div className="space-y-3">{children}</div> : <p className="text-sm text-ink-3">{empty}</p>}
    </section>
  );
}

function Feed({ view, actions }: { view: TodayView; actions: TodayActions }) {
  const t = useT();
  const locale = useLocale();
  const { active, speak, voiceOpen } = useBriefPlayer();
  const { settings, summary } = view;
  const projects = useApp(s => s.projects).filter(p => settings.projectIds.includes(p.id));
  const [projectId, setProjectId] = useState("");
  const [creating, setCreating] = useState(false);
  const paused = summary.paused;
  const selected = projects.some(p => p.id === projectId) ? projectId : "";
  const inProject = (record: { projectId: string | null }) => !selected || record.projectId === selected;
  const items = view.items.filter(inProject);
  const open = items.filter(i => i.status === "open" && (i.snoozedUntil ?? 0) <= actions.now);
  const deferred = items.filter(i => i.status === "dismissed" || (i.snoozedUntil ?? 0) > actions.now);
  const goals = view.goals.filter(inProject);
  const finished = (goal: TodayView["goals"][number]) => goal.status === "completed" || goal.status === "cancelled";
  const waiting = (goal: TodayView["goals"][number]) => ["needs-input", "review", "failed", "overdue"].includes(goal.status);
  const reviewable = (item: TodayItem) => !paused && !summary.running && (item.goalId
    ? goals.some(g => g.id === item.goalId && g.lastChatId === item.chatId && canReviewGoal(g, actions.now))
    : view.runs.some(r => r.chatId === item.chatId && r.kind !== "goal" && r.status !== "running"));
  const itemCard = (i: TodayItem) => <ItemCard key={i.id} item={i} actions={actions} reviewable={i.kind === "attention" && reviewable(i)} listen={i.kind === "brief" && (
    <Button size="sm" disabled={voiceOpen} onClick={() => speak(i.id, i.detail)}
      icon={active === i.id ? <Square aria-hidden className="size-3.5" /> : <Volume2 aria-hidden className="size-3.5" />}>
      {active === i.id ? t("common.stop") : t("today.listen")}
    </Button>
  )} />;
  const goalCard = (g: TodayView["goals"][number]) => <GoalCard key={g.id} goal={g} actions={actions} paused={paused} />;
  const runs = view.runs.filter(inProject);
  const briefings = open.filter(i => i.kind === "brief");
  const latestBrief = briefings.slice().sort((a, b) => b.createdAt - a.createdAt)[0];
  const current = latestBrief ? briefings.filter(b => new Date(b.createdAt).toDateString() === new Date(latestBrief.createdAt).toDateString()) : [];
  return (
    <div className="space-y-7">
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="primary" icon={<Plus className="size-3.5" />} disabled={paused || actions.busy} onClick={() => setCreating(true)}>{t("today.newGoal")}</Button>
          <Button size="sm" onClick={() => actions.change(api.checkToday)} loading={summary.running} disabled={actions.busy || paused} icon={<RefreshCw className="size-3.5" />}>
            {summary.running ? t("nav.working") : t("today.check")}
          </Button>
          <Button size="sm" disabled={actions.busy} onClick={() => actions.change(() => api.updateToday({ ...settings, paused: !paused }, summary.revision))}
            icon={paused ? <Play className="size-3.5" /> : <Pause className="size-3.5" />}>{paused ? t("today.resume") : t("today.pause")}</Button>
          <Link to="/settings?section=today" className={buttonClass({ variant: "ghost", size: "sm" })}><SlidersHorizontal className="size-3.5" />{t("today.customize")}</Link>
          {!!projects.length && <Select className="min-w-0 sm:ml-auto sm:max-w-56" aria-label={t("nav.projects")} value={selected} onChange={setProjectId}>
            <option value="">{t("nav.allProjects")}</option>
            {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </Select>}
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-ink-3" aria-live="polite">
          {paused && <StatusPill tone="warn">{t("schedules.paused")}</StatusPill>}
          {summary.lastCheckAt && <span>{t("today.last", { time: time(summary.lastCheckAt, locale) })}</span>}
          {!paused && summary.nextCheckAt && <span>{t("today.next", { time: time(summary.nextCheckAt, locale) })}</span>}
        </div>
      </div>
      {current.map(itemCard)}
      <Section icon={<TriangleAlert className="size-4 text-warn" aria-hidden />} title={t("today.needs")} empty={t("today.nothing")}>
        {[...open.filter(i => ["decision", "follow-up", "attention"].includes(i.kind)).map(itemCard), ...goals.filter(waiting).map(goalCard)]}
      </Section>
      <Section icon={<CalendarClock className="size-4 text-accent" aria-hidden />} title={t("today.upcoming")} empty={t("today.noMeetings")}>
        {open.filter(i => i.kind === "meeting").sort((a, b) => (a.dueAt ?? 0) - (b.dueAt ?? 0)).map(itemCard)}
      </Section>
      <Section icon={<Target className="size-4 text-accent" aria-hidden />} title={t("today.working")} empty={t("today.emptyWork")}>
        {goals.filter(g => !finished(g) && !waiting(g)).map(goalCard)}
      </Section>
      <Section icon={<CircleCheck className="size-4 text-ok" aria-hidden />} title={t("today.completed")} empty={t("today.emptyDone")}>
        {[...goals.filter(finished).map(goalCard), ...items.filter(i => i.status === "done" || (open.includes(i) && i.kind === "completed")).map(itemCard)]}
      </Section>
      {(deferred.length > 0 || briefings.length > current.length) && <details className="border-t border-line pt-4">
        <summary className="cursor-pointer text-sm font-medium text-ink-2">{t("today.earlier")}</summary>
        <div className="mt-3 space-y-3">{[...deferred, ...briefings.filter(i => !current.includes(i))].map(itemCard)}</div>
      </details>}
      {runs.length > 0 && <ActivityLog runs={runs} />}
      {creating && <NewGoal settings={settings} actions={actions} projectId={selected || null} onClose={() => setCreating(false)} />}
    </div>
  );
}

export function TodayPage() {
  const t = useT();
  const locale = useLocale();
  const { view, problem, reload, ...actions } = useToday();
  const date = new Date(actions.now).toLocaleDateString(locale, { weekday: "long", day: "numeric", month: "long" });
  return (
    <Page title={t("nav.today")} description={view?.settings.enabled ? date : undefined}>
      {problem && <Notice className="mb-4" tone="bad" action={<Button size="sm" onClick={reload}>{t("common.tryAgain")}</Button>}>{t("today.loadError")}</Notice>}
      {!view ? !problem && <div className="flex items-center gap-2 text-sm text-ink-3"><Spinner />{t("common.loading")}</div>
        : view.settings.enabled ? <Feed view={view} actions={actions} /> : <TodaySetup view={view} actions={actions} onboarding />}
    </Page>
  );
}
