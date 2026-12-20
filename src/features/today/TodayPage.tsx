import { useState, type ReactNode } from "react";
import { Link, useNavigate } from "react-router";
import { CalendarClock, Check, Clock, Headphones, MessageCircle, MessagesSquare, MoreHorizontal, Pause, Play, Plus, RefreshCw, SlidersHorizontal, Square, Sun, Target, Trash2, TriangleAlert, Volume2 } from "lucide-react";
import type { TodayItem, TodayItemCommand, TodayView } from "@shared/types";
import { classifyTodayInbox } from "@shared/today-inbox";
import { validNotePath } from "@shared/today-source";
import { Button, buttonClass, Card, cn, Dot, IconButton, Menu, MenuItem, MenuSeparator, Notice, Page, Select, Spinner, StatusPill } from "@/design/ui";
import { useLocale, useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { api } from "@/lib/api";
import { useCopyFeedback } from "@/lib/useCopyFeedback";
import { canReviewGoal, useToday, type TodayActions } from "./useToday";
import { TodaySetup } from "./TodaySettings";
import { GoalCard, NewGoal } from "./Goals";
import { CompletedSection } from "./CompletedSection";
import { EarlierSection } from "./EarlierSection";
import { ActivitySection } from "./ActivitySection";
import { JobInboxCard } from "./JobInboxCard";
import { TriggersPanel } from "./TriggersPanel";
import { useJobs } from "./useJobs";
import { ItemSources } from "./ItemSources";
import { useBriefPlayer } from "./useBriefPlayer";

const time = (ts: number, locale: string) =>
  new Date(ts).toLocaleString(locale, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

function ItemCard({ item, actions, listen, reviewable, onDelete }: {
  item: TodayItem; actions: TodayActions; listen?: ReactNode; reviewable: boolean; onDelete?: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const navigate = useNavigate();
  const project = useApp(s => s.projects.find(p => p.id === item.projectId));
  const podcast = useApp(s => s.plugins.some(p => p.id === "podcast" && p.state === "ready"));
  const memorySuggestions = useApp(s => s.memorySuggestions);
  const itemNotePaths = new Set(item.sources.flatMap(s => s.note && validNotePath(s.note.path) ? [s.note.path] : []));
  const noteSuggestions = memorySuggestions.filter(s =>
    s.sourceChatId === item.chatId && s.sourceNotePath && itemNotePaths.has(s.sourceNotePath));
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
      {(item.sources.length > 0 || noteSuggestions.length > 0) && <ItemSources item={item} suggestions={noteSuggestions} />}
      {attention && !closed && reviewable && <p className="text-xs text-ink-3">{t("today.reviewHint")}</p>}
      <div className="flex flex-wrap items-center gap-2">
        {closed ? (
          <>
            <Button size="sm" disabled={actions.busy} onClick={() => send("restore")}>{t("today.restore")}</Button>
            {onDelete && <Button size="sm" variant="ghost" disabled={actions.busy} onClick={onDelete} icon={<Trash2 className="size-3.5" aria-hidden />}>{t("common.delete")}</Button>}
            <Menu
              align="end"
              trigger={
                <IconButton size="sm" label={t("today.itemActions")} disabled={actions.busy} tip={false} className="ml-auto">
                  <MoreHorizontal className="size-4" aria-hidden />
                </IconButton>
              }
            >
              <MenuItem icon={<MessagesSquare className="size-4" aria-hidden />} onSelect={() => navigate(`/chat/${item.chatId}`)}>
                {t("today.history")}
              </MenuItem>
            </Menu>
          </>
        ) : (
          <>
            {attention
              ? reviewable
                ? <Button size="sm" variant="soft" disabled={actions.busy} onClick={() => send("review")} icon={<MessageCircle className="size-3.5" aria-hidden />}>{t("today.reviewChat")}</Button>
                : <Link to={`/chat/${item.chatId}`} className={buttonClass({ size: "sm" })}><MessagesSquare className="size-3.5" aria-hidden />{t("today.history")}</Link>
              : <Button size="sm" variant="soft" disabled={actions.busy} onClick={() => send("discuss")} icon={<MessageCircle className="size-3.5" aria-hidden />}>{t("today.discuss")}</Button>}
            {brief ? listen : item.kind !== "completed"
              ? <Button size="sm" variant="ghost" disabled={actions.busy} onClick={() => send("done")} icon={<Check className="size-3.5" aria-hidden />}>{t("today.markDone")}</Button>
              : null}
            {onDelete && <Button size="sm" variant="ghost" disabled={actions.busy} onClick={onDelete} icon={<Trash2 className="size-3.5" aria-hidden />}>{t("common.delete")}</Button>}
            <Menu
              align="end"
              trigger={
                <IconButton size="sm" label={t("today.itemActions")} disabled={actions.busy} tip={false} className="ml-auto">
                  <MoreHorizontal className="size-4" aria-hidden />
                </IconButton>
              }
            >
              {brief && podcast && (
                <MenuItem icon={<Headphones className="size-4" aria-hidden />} onSelect={() => send("podcast")}>
                  {t("today.podcast")}
                </MenuItem>
              )}
              {!item.read && (
                <MenuItem icon={<Check className="size-4" aria-hidden />} onSelect={() => send("read")}>
                  {t("today.read")}
                </MenuItem>
              )}
              {!brief && item.kind !== "completed" && (
                <MenuItem icon={<Clock className="size-4" aria-hidden />} onSelect={() => send("snooze", Date.now() + 3_600_000)}>
                  {t("today.snooze")}
                </MenuItem>
              )}
              {!(attention && !reviewable) && (
                <MenuItem icon={<MessagesSquare className="size-4" aria-hidden />} onSelect={() => navigate(`/chat/${item.chatId}`)}>
                  {t("today.history")}
                </MenuItem>
              )}
              <MenuSeparator />
              <MenuItem danger onSelect={() => send("dismiss")}>
                {t("common.dismiss")}
              </MenuItem>
            </Menu>
          </>
        )}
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
  const deferred = items.filter(i => i.status === "dismissed" || (i.status === "open" && (i.snoozedUntil ?? 0) > actions.now));
  const goals = view.goals.filter(inProject);
  const finished = (goal: TodayView["goals"][number]) => goal.status === "completed" || goal.status === "cancelled";
  const waiting = (goal: TodayView["goals"][number]) => ["needs-input", "review", "failed", "overdue"].includes(goal.status);
  const reviewable = (item: TodayItem) => !paused && !summary.running && (item.goalId
    ? goals.some(g => g.id === item.goalId && g.lastChatId === item.chatId && canReviewGoal(g, actions.now))
    : view.runs.some(r => r.chatId === item.chatId && r.kind !== "goal" && r.status !== "running"));
  const itemCard = (i: TodayItem, onDelete?: () => void) => <ItemCard key={i.id} item={i} actions={actions} onDelete={onDelete} reviewable={i.kind === "attention" && reviewable(i)} listen={i.kind === "brief" && (
    <Button size="sm" disabled={voiceOpen} onClick={() => speak(i.id, i.detail)}
      icon={active === i.id ? <Square aria-hidden className="size-3.5" /> : <Volume2 aria-hidden className="size-3.5" />}>
      {active === i.id ? t("common.stop") : t("today.listen")}
    </Button>
  )} />;
  const goalCard = (g: TodayView["goals"][number], onDelete?: () => void) => <GoalCard key={g.id} goal={g} actions={actions} paused={paused} onDelete={onDelete} />;
  const runs = view.runs.filter(inProject);
  const briefings = open.filter(i => i.kind === "brief");
  const latestBrief = briefings.slice().sort((a, b) => b.createdAt - a.createdAt)[0];
  const current = latestBrief ? briefings.filter(b => new Date(b.createdAt).toDateString() === new Date(latestBrief.createdAt).toDateString()) : [];
  const earlierItems = [...deferred, ...briefings.filter(i => !current.includes(i))];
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
      {current.map(i => itemCard(i))}
      <Section icon={<TriangleAlert className="size-4 text-warn" aria-hidden />} title={t("today.needs")} empty={t("today.nothing")}>
        {[...open.filter(i => ["decision", "follow-up", "attention"].includes(i.kind)).map(i => itemCard(i)), ...goals.filter(waiting).map(g => goalCard(g))]}
      </Section>
      <Section icon={<CalendarClock className="size-4 text-accent" aria-hidden />} title={t("today.upcoming")} empty={t("today.noMeetings")}>
        {open.filter(i => i.kind === "meeting").sort((a, b) => (a.dueAt ?? 0) - (b.dueAt ?? 0)).map(i => itemCard(i))}
      </Section>
      <Section icon={<Target className="size-4 text-accent" aria-hidden />} title={t("today.working")} empty={t("today.emptyWork")}>
        {goals.filter(g => !finished(g) && !waiting(g)).map(g => goalCard(g))}
      </Section>
      <CompletedSection
        goals={goals.filter(finished)}
        items={items.filter(i => i.status === "done" || (open.includes(i) && i.kind === "completed"))}
        actions={actions}
        formatTime={(ts) => time(ts, locale)}
        renderGoal={goalCard}
        renderItem={itemCard}
      />
      {earlierItems.length > 0 && (
        <EarlierSection
          items={earlierItems}
          actions={actions}
          formatTime={(ts) => time(ts, locale)}
          renderItem={itemCard}
        />
      )}
      {runs.length > 0 && (
        <ActivitySection
          runs={runs}
          allRuns={view.runs}
          allItems={view.items}
          actions={actions}
          formatTime={(ts) => time(ts, locale)}
        />
      )}
      {creating && <NewGoal settings={settings} actions={actions} projectId={selected || null} onClose={() => setCreating(false)} />}
    </div>
  );
}

export function TodayPage() {
  const t = useT();
  const locale = useLocale();
  const { view, problem, reload, ...actions } = useToday();
  const jobActions = useJobs(reload);
  const [delivery,setDelivery] = useState<{runId:string;body:string;projectId:string|null}>();
  const date = new Date(actions.now).toLocaleDateString(locale, { weekday: "long", day: "numeric", month: "long" });
  const inbox = view ? classifyTodayInbox(view, actions.now) : null;
  const hasLocalInbox = Boolean(
    inbox && (inbox.needsYou.jobs.length || inbox.working.jobs.length || inbox.waiting.jobs.length || inbox.ready.jobs.length || (view?.triggers?.length ?? 0) > 0),
  );
  return (
    <Page title={t("nav.today")} description={view?.settings.enabled ? date : undefined}>
      {problem && <Notice className="mb-4" tone="bad" action={<Button size="sm" onClick={reload}>{t("common.tryAgain")}</Button>}>{t("today.loadError")}</Notice>}
      {!view ? !problem && <div className="flex items-center gap-2 text-sm text-ink-3"><Spinner />{t("common.loading")}</div>
        : view.settings.enabled ? (
          <div className="space-y-7">
            <Feed view={view} actions={actions} />
            {delivery && <NewGoal settings={view.settings} actions={actions} projectId={delivery.projectId}
              delivery={{runId:delivery.runId,body:delivery.body}} onClose={() => setDelivery(undefined)} />}
            {inbox && (inbox.needsYou.jobs.length > 0 || inbox.working.jobs.length > 0 || inbox.waiting.jobs.length > 0 || inbox.ready.jobs.length > 0) && (
              <div className="space-y-4">
                {jobActions.error && <Notice tone="bad">{jobActions.error}</Notice>}
                {inbox.needsYou.jobs.map((entry) => (
                  <JobInboxCard key={entry.occurrence.runId} entry={entry} busy={jobActions.busyId === entry.occurrence.runId} onDecide={jobActions.decideReview} onAnswer={jobActions.answer} onControl={jobActions.controlJob} />
                ))}
                {inbox.working.jobs.map((entry) => (
                  <JobInboxCard key={entry.occurrence.runId} entry={entry} busy={jobActions.busyId === entry.occurrence.runId} onDecide={jobActions.decideReview} onAnswer={jobActions.answer} onControl={jobActions.controlJob} />
                ))}
                {inbox.waiting.jobs.map((entry) => (
                  <JobInboxCard key={entry.occurrence.runId} entry={entry} busy={jobActions.busyId === entry.occurrence.runId} onDecide={jobActions.decideReview} onAnswer={jobActions.answer} onControl={jobActions.controlJob} />
                ))}
                {inbox.ready.jobs.map((entry) => (
                  <JobInboxCard onDelivery={view.summary.paused || view.goals.some(g => g.action?.reviewedDraft?.runId === entry.occurrence.runId) ? undefined : setDelivery} key={`ready_${entry.occurrence.runId}`} entry={entry} busy={jobActions.busyId === entry.occurrence.runId} onDecide={jobActions.decideReview} onAnswer={jobActions.answer} onControl={jobActions.controlJob} />
                ))}
              </div>
            )}
            <TriggersPanel triggers={view.triggers ?? []} onChanged={reload} />
          </div>
        ) : hasLocalInbox && inbox ? (
          <div className="space-y-6">
            <div className="space-y-3">
              {jobActions.error && <Notice tone="bad">{jobActions.error}</Notice>}
              {inbox.needsYou.jobs.map((entry) => (
                <JobInboxCard key={entry.occurrence.runId} entry={entry} busy={jobActions.busyId === entry.occurrence.runId} onDecide={jobActions.decideReview} onAnswer={jobActions.answer} onControl={jobActions.controlJob} />
              ))}
              {inbox.working.jobs.map((entry) => (
                <JobInboxCard key={entry.occurrence.runId} entry={entry} busy={jobActions.busyId === entry.occurrence.runId} onDecide={jobActions.decideReview} onAnswer={jobActions.answer} onControl={jobActions.controlJob} />
              ))}
              {inbox.waiting.jobs.map((entry) => (
                <JobInboxCard key={entry.occurrence.runId} entry={entry} busy={jobActions.busyId === entry.occurrence.runId} onDecide={jobActions.decideReview} onAnswer={jobActions.answer} onControl={jobActions.controlJob} />
              ))}
              {inbox.ready.jobs.map((entry) => (
                <JobInboxCard key={`ready_${entry.occurrence.runId}`} entry={entry} busy={jobActions.busyId === entry.occurrence.runId} onDecide={jobActions.decideReview} onAnswer={jobActions.answer} onControl={jobActions.controlJob} />
              ))}
            </div>
            <TriggersPanel triggers={view.triggers ?? []} onChanged={reload} />
            <TodaySetup view={view} actions={actions} onboarding />
          </div>
        ) : <TodaySetup view={view} actions={actions} onboarding />}
    </Page>
  );
}
