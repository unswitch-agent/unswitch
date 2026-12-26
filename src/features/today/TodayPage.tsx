import { useState, type ReactNode } from "react";
import { Link, useNavigate } from "react-router";
import { CalendarClock, Check, Clock, Headphones, MessageCircle, MessagesSquare, MoreHorizontal, Pause, Play, Plus, RefreshCw, Reply, SlidersHorizontal, Split, Square, Sun, Trash2, TriangleAlert, Volume2 } from "lucide-react";
import type { TodayItem, TodayItemCommand, TodayView } from "@shared/types";
import { classifyTodayInbox, todayItemState, type InboxJobEntry } from "@shared/today-inbox";
import { validNotePath } from "@shared/today-source";
import { Button, buttonClass, IconButton, Menu, MenuItem, MenuSeparator, Notice, Page, Select, Spinner, StatusPill } from "@/design/ui";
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
import { TodayRow } from "./TodayRow";
import { TriggersPanel } from "./TriggersPanel";
import { useJobs } from "./useJobs";
import { ItemSources } from "./ItemSources";
import { HeadButton } from "@/features/tiles/HeadButton";
import { useBriefPlayer } from "./useBriefPlayer";

/** What each kind of thing looks like in the list. */
const KINDS: Record<TodayItem["kind"], [ReactNode, ("hot" | "accent" | "deep")?]> = {
  brief: [<Sun key="i" className="size-5.5" />, "accent"],
  decision: [<Split key="i" className="size-5.5" />, "hot"],
  attention: [<TriangleAlert key="i" className="size-5.5" />, "hot"],
  meeting: [<CalendarClock key="i" className="size-5.5" />, "deep"],
  "follow-up": [<Reply key="i" className="size-5.5" />, "accent"],
  completed: [<Check key="i" className="size-5.5" />],
};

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
  const state = todayItemState(item, actions.now);
  const closed = state === "deferred" || state === "done";
  const send = (command: TodayItemCommand, until?: number) => actions.change(() => api.updateTodayItem(item.id, command, actions.revision, until));
  const [icon, tone] = KINDS[item.kind];
  const actionsRow = (
    <>
      {closed ? (
        <>
          <Button disabled={actions.busy} onClick={() => send("restore")}>{t("today.restore")}</Button>
          {onDelete && <Button variant="ghost" disabled={actions.busy} onClick={onDelete} icon={<Trash2 className="size-4" aria-hidden />}>{t("common.delete")}</Button>}
          <Menu
            align="end"
            trigger={
              <IconButton label={t("today.itemActions")} disabled={actions.busy} tip={false}>
                <MoreHorizontal className="size-5" aria-hidden />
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
              ? <Button variant="soft" disabled={actions.busy} onClick={() => send("review")} icon={<MessageCircle className="size-4" aria-hidden />}>{t("today.reviewChat")}</Button>
              : <Link to={`/chat/${item.chatId}`} className={buttonClass({})}><MessagesSquare className="size-4" aria-hidden />{t("today.history")}</Link>
            : <Button variant="soft" disabled={actions.busy} onClick={() => send("discuss")} icon={<MessageCircle className="size-4" aria-hidden />}>{t("today.discuss")}</Button>}
          {state === "active" && (
            <Button variant="ghost" disabled={actions.busy} onClick={() => send("done")} icon={<Check className="size-4" aria-hidden />}>{t("today.markDone")}</Button>
          )}
          {listen}
          {onDelete && <Button variant="ghost" disabled={actions.busy} onClick={onDelete} icon={<Trash2 className="size-4" aria-hidden />}>{t("common.delete")}</Button>}
          <Menu
            align="end"
            trigger={
              <IconButton label={t("today.itemActions")} disabled={actions.busy} tip={false}>
                <MoreHorizontal className="size-5" aria-hidden />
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
    </>
  );
  return (
    <TodayRow kind={item.kind} icon={icon} tone={closed ? undefined : tone} unread={!item.read && !closed} closed={closed} title={item.title} actions={actionsRow}
      meta={<>
        <span>{t(`today.item.${item.kind}`)}</span>
        {project && <span>{project.name}</span>}
        <span className={item.dueAt ? "font-medium text-ink" : undefined}>{time(item.dueAt ?? item.createdAt, locale)}</span>
        {snoozed && item.snoozedUntil && <span>{t("today.until", { time: time(item.snoozedUntil, locale) })}</span>}
      </>}>
      {item.detail && <p className="whitespace-pre-wrap">{item.detail}</p>}
      {item.draft && <details className="rounded-sm bg-sunken p-3">
        <summary className="font-medium">{t("today.draft")}</summary>
        <div className="mt-3 space-y-2">
          <p className="whitespace-pre-wrap text-ink-2">{item.draft}</p>
          <Button onClick={async () => {
            if (item.draft && !await copy(item.draft)) useApp.getState().toast(t("chat.copyBlocked"), "bad");
          }}>{copied ? t("common.copied") : t("common.copy")}</Button>
        </div>
      </details>}
      {(item.sources.length > 0 || noteSuggestions.length > 0) && <ItemSources item={item} suggestions={noteSuggestions} />}
      {attention && !closed && reviewable && <p className="text-sm text-ink-3">{t("today.reviewHint")}</p>}
    </TodayRow>
  );
}

function Section({ title, empty, children }: { title: string; empty?: string; children: ReactNode[] }) {
  if (!children.length && !empty) return null;
  return (
    <section>
      <h2 className="mb-3 flex items-baseline gap-2.5 ui-heading">{title}
        {children.length > 0 && <span className="text-base font-normal tracking-normal text-ink-3">{children.length}</span>}
      </h2>
      {children.length ? <div className="today-list">{children}</div> : <p className="text-ink-2">{empty}</p>}
    </section>
  );
}

function Feed({ view, actions, renderJob }: {
  view: TodayView;
  actions: TodayActions;
  renderJob: (entry: InboxJobEntry) => ReactNode;
}) {
  const t = useT();
  const locale = useLocale();
  const { settings, summary } = view;
  const projects = useApp(s => s.projects).filter(p => settings.projectIds.includes(p.id));
  const [projectId, setProjectId] = useState("");
  const [creating, setCreating] = useState(false);
  const paused = summary.paused;
  const selected = projects.some(p => p.id === projectId) ? projectId : "";
  const inProject = (record: { projectId: string | null }) => !selected || record.projectId === selected;
  const items = view.items.filter(inProject);
  const open = items.filter(i => todayItemState(i, actions.now) === "active");
  const deferred = items.filter(i => todayItemState(i, actions.now) === "deferred");
  const { active, speak, voiceOpen } = useBriefPlayer(open);
  const goals = view.goals.filter(inProject);
  const jobs = view.jobs;
  const projectJobs = selected && jobs ? new Set(jobs.definitions.filter(inProject).map(d => d.jobId)) : null;
  const inbox = classifyTodayInbox({
    ...view, items, goals,
    jobs: jobs && projectJobs ? { ...jobs, occurrences: jobs.occurrences.filter(o => projectJobs.has(o.jobId)) } : jobs,
  }, actions.now);
  const reviewable = (item: TodayItem) => !paused && !summary.running && (item.goalId
    ? goals.some(g => g.id === item.goalId && g.lastChatId === item.chatId && canReviewGoal(g, actions.now))
    : view.runs.some(r => r.chatId === item.chatId && r.kind !== "goal" && r.status !== "running"));
  const itemCard = (i: TodayItem, onDelete?: () => void) => <ItemCard key={i.id} item={i} actions={actions} onDelete={onDelete} reviewable={i.kind === "attention" && reviewable(i)} listen={i.kind === "brief" && (
    <Button disabled={voiceOpen} onClick={() => speak(i.id, i.detail)}
      icon={active === i.id ? <Square aria-hidden className="size-4" /> : <Volume2 aria-hidden className="size-4" />}>
      {active === i.id ? t("common.stop") : t("today.listen")}
    </Button>
  )} />;
  const goalCard = (g: TodayView["goals"][number], onDelete?: () => void) => <GoalCard key={g.id} goal={g} actions={actions} paused={paused} onDelete={onDelete} />;
  const decisions = [
    ...inbox.needsYou.jobs.map(renderJob),
    ...inbox.needsYou.items.map(i => itemCard(i)),
    ...inbox.needsYou.goals.map(g => goalCard(g)),
  ];
  const runs = view.runs.filter(inProject);
  const briefings = open.filter(i => i.kind === "brief");
  const latestBrief = briefings.slice().sort((a, b) => b.createdAt - a.createdAt)[0];
  const current = latestBrief ? briefings.filter(b => new Date(b.createdAt).toDateString() === new Date(latestBrief.createdAt).toDateString()) : [];
  const earlierItems = [...deferred, ...briefings.filter(i => !current.includes(i))];
  return (
    <div data-voice-ok="ask" className="space-y-9">
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="primary" icon={<Plus className="size-4" />} disabled={paused || actions.busy} onClick={() => setCreating(true)}>{t("today.newGoal")}</Button>
          <HeadButton onClick={() => actions.change(api.checkToday)} loading={summary.running} disabled={actions.busy || paused} icon={<RefreshCw className="size-4" />}>
            {summary.running ? t("nav.working") : t("today.check")}
          </HeadButton>
          <HeadButton disabled={actions.busy} onClick={() => actions.change(() => api.updateToday({ ...settings, paused: !paused }, summary.revision))}
            icon={paused ? <Play className="size-4" /> : <Pause className="size-4" />}>{paused ? t("today.resume") : t("today.pause")}</HeadButton>
          <Link to="/settings?section=today" className={buttonClass({ variant: "ghost", className: "max-sm:px-3" })}><SlidersHorizontal className="size-4" aria-hidden /><span className="max-sm:sr-only">{t("today.customize")}</span></Link>
          {!!projects.length && <Select className="min-w-0 sm:ml-auto sm:max-w-56" aria-label={t("nav.projects")} value={selected} onChange={setProjectId}>
            <option value="">{t("nav.allProjects")}</option>
            {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </Select>}
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm text-ink-2" aria-live="polite">
          {paused && <StatusPill tone="warn">{t("schedules.paused")}</StatusPill>}
          {summary.lastCheckAt && <span>{t("today.last", { time: time(summary.lastCheckAt, locale) })}</span>}
          {!paused && summary.nextCheckAt && <span>{t("today.next", { time: time(summary.nextCheckAt, locale) })}</span>}
        </div>
      </div>
      {!decisions.length && current.map(i => itemCard(i))}
      <Section title={t("today.needs")} empty={t("today.nothing")}>
        {decisions}
      </Section>
      {decisions.length > 0 && current.map(i => itemCard(i))}
      <Section title={t("today.ready")}>
        {[...inbox.ready.items.map(i => itemCard(i)), ...inbox.ready.jobs.map(renderJob)]}
      </Section>
      <Section title={t("today.upcoming")} empty={t("today.noMeetings")}>
        {open.filter(i => i.kind === "meeting").sort((a, b) => (a.dueAt ?? 0) - (b.dueAt ?? 0)).map(i => itemCard(i))}
      </Section>
      <Section title={t("today.working")} empty={t("today.emptyWork")}>
        {[...inbox.working.goals.map(g => goalCard(g)), ...inbox.working.jobs.map(renderJob)]}
      </Section>
      <Section title={t("today.waiting")}>
        {[...inbox.waiting.goals.map(g => goalCard(g)), ...inbox.waiting.jobs.map(renderJob)]}
      </Section>
      <CompletedSection
        goals={inbox.completed.goals}
        items={inbox.completed.items}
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
  const local = view && !view.settings.enabled ? classifyTodayInbox(view, actions.now) : null;
  const localJobs = local ? [...local.needsYou.jobs, ...local.ready.jobs, ...local.working.jobs, ...local.waiting.jobs] : [];
  const renderJob = (entry: InboxJobEntry) => {
    const { runId, state } = entry.occurrence;
    const canDeliver = state === "completed" && view?.settings.enabled && !view.summary.paused &&
      !view.goals.some(g => g.action?.reviewedDraft?.runId === runId);
    return (
      <JobInboxCard key={runId} entry={entry} busy={jobActions.busyId === runId}
        onDelivery={canDeliver ? setDelivery : undefined}
        onDecide={jobActions.decideReview} onAnswer={jobActions.answer} onControl={jobActions.controlJob} />
    );
  };
  return (
    <Page title={t("nav.today")} description={view?.settings.enabled ? <span className="page-date">{date}</span> : undefined}>
      {problem && <Notice className="mb-4" tone="bad" action={<Button size="sm" onClick={reload}>{t("common.tryAgain")}</Button>}>{t("today.loadError")}</Notice>}
      {!view ? !problem && <div className="flex items-center gap-2 text-sm text-ink-3"><Spinner />{t("common.loading")}</div>
        : view.settings.enabled ? (
          <div className="space-y-7">
            {jobActions.error && <Notice tone="bad">{jobActions.error}</Notice>}
            <Feed view={view} actions={actions} renderJob={renderJob} />
            {delivery && <NewGoal settings={view.settings} actions={actions} projectId={delivery.projectId}
              delivery={{runId:delivery.runId,body:delivery.body}} onClose={() => setDelivery(undefined)} />}
            <TriggersPanel triggers={view.triggers ?? []} onChanged={reload} />
          </div>
        ) : localJobs.length > 0 || !!view.triggers?.length ? (
          <div className="space-y-6">
            {jobActions.error && <Notice tone="bad">{jobActions.error}</Notice>}
            <div className="today-list">{localJobs.map(renderJob)}</div>
            <TriggersPanel triggers={view.triggers ?? []} onChanged={reload} />
            <TodaySetup view={view} actions={actions} onboarding />
          </div>
        ) : <TodaySetup view={view} actions={actions} onboarding />}
    </Page>
  );
}
