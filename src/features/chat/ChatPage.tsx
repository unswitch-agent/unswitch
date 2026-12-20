import { ChatMenu } from "@/app/ChatMenu";
import { NavToggle } from "@/app/Shell";
import { lazyImport } from "@/design/ErrorBoundary";
import { Button, cn, Dot, EmptyState, IconButton, Spinner, Tip } from "@/design/ui";
import { MoveChatToProjectModal } from "@/features/projects/MoveChatModals";
import { api } from "@/lib/api";
import { greeting } from "@/lib/format";
import { type MessageKey, useLocale, useT } from "@/lib/i18n";
import { attempt, useApp } from "@/lib/store";
import type { Attachment, ChatMessage } from "@shared/types";
import { ArrowDown, ArrowRight, Bike, BrainCircuit, CalendarClock, FolderClosed, FolderInput, Headphones, ListTodo, MessageSquareDashed, PanelRight, PanelRightClose, TrendingUp, X } from "lucide-react";
import { Suspense, useEffect, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { Composer } from "./Composer";
import { MessageView } from "./MessageView";
import { ModelPicker } from "./ModelPicker";
import { useChatScroll } from "./useChatScroll";

const AgentActivityPanel = lazyImport(() => import("./AgentActivityPanel"), (m) => m.AgentActivityPanel);
const ChatToScheduleModal = lazyImport(() => import("@/features/schedules/ScheduleTaskModal"), (m) => m.ChatToScheduleModal);

const EXAMPLES: {
  icon: typeof Headphones;
  tint: string;
  titleKey: MessageKey;
  detailKey: MessageKey;
  promptKey: MessageKey;
}[] = [
  {
    icon: Headphones,
    tint: "bg-indigo-500/10 text-indigo-600 dark:bg-indigo-400/15 dark:text-indigo-300",
    titleKey: "chat.example1Title",
    detailKey: "chat.example1Detail",
    promptKey: "chat.example1Prompt",
  },
  {
    icon: ListTodo,
    tint: "bg-amber-500/12 text-amber-700 dark:bg-amber-400/15 dark:text-amber-300",
    titleKey: "chat.example2Title",
    detailKey: "chat.example2Detail",
    promptKey: "chat.example2Prompt",
  },
  {
    icon: TrendingUp,
    tint: "bg-emerald-500/10 text-emerald-700 dark:bg-emerald-400/15 dark:text-emerald-300",
    titleKey: "chat.example3Title",
    detailKey: "chat.example3Detail",
    promptKey: "chat.example3Prompt",
  },
  {
    icon: Bike,
    tint: "bg-sky-500/10 text-sky-700 dark:bg-sky-400/15 dark:text-sky-300",
    titleKey: "chat.example4Title",
    detailKey: "chat.example4Detail",
    promptKey: "chat.example4Prompt",
  },
];

const EMPTY: ChatMessage[] = [];

// ---------- A brand new chat ----------

function NewChat() {
  const t = useT();
  const locale = useLocale();
  const name = useApp((s) => s.settings.profileName);
  const today = useApp((s) => s.today);
  const projects = useApp((s) => s.projects);
  const [params, setParams] = useSearchParams();
  const project = projects.find((p) => p.id === params.get("project"));
  const navigate = useNavigate();
  const draftKey = project ? `new:${project.id}` : "new";
  const pending = useApp((s) => s.pendingModels[draftKey] ?? null);
  const pendingEffort = useApp((s) => s.pendingEfforts[draftKey] ?? null);

  const start = async (text: string, attachments: Attachment[] = []) => {
    const app = useApp.getState();
    const id = await app.send(null, text, {
      attachments,
      projectId: project?.id ?? null,
      model: app.pendingModels[draftKey] ?? null,
      thinkingEffort: app.pendingEfforts[draftKey] ?? null,
    });
    if (!id) return false;
    useApp.getState().setPendingModel(draftKey, null);
    useApp.getState().setPendingEffort(draftKey, null);
    navigate(`/chat/${id}`);
    return true;
  };

  return (
    <div className="hero-atmosphere flex h-full flex-col">
      <header className="flex h-14 shrink-0 items-center px-3">
        <NavToggle />
      </header>
      <div className="relative flex min-h-0 flex-1 flex-col overflow-y-auto">
        <div className="mx-auto flex w-full max-w-[44rem] flex-1 flex-col justify-end px-4 pb-4 sm:justify-center sm:px-6 sm:pb-[12vh]">
          <div className="mb-7 animate-rise sm:mb-9 sm:text-center">
            <h1 className="font-hero text-[2rem] leading-[1.15] text-ink sm:text-[2.625rem]">{greeting(name, locale)}</h1>
            <p className="mt-2 text-base font-normal text-ink-2/90 sm:text-[1.0625rem]">{t("chat.subtitle")}</p>
            {!project && today?.enabled && (
              <Link to="/today" className="mt-3 inline-flex min-h-9 items-center gap-2 rounded-full bg-accent-soft px-3.5 text-sm font-medium text-accent transition-colors hover:bg-pressed">
                {t("nav.today")}
                {today.unread > 0 && <span className="text-ink-2">{t("today.unread", { count: today.unread })}</span>}
                <ArrowRight aria-hidden className="size-3.5" />
              </Link>
            )}
          </div>

          {project && (
            <div className="mb-3 flex sm:justify-center">
              <span className="inline-flex h-8 items-center gap-2 rounded-full bg-sunken pr-1 pl-3 text-[0.8125rem] text-ink-2">
                <FolderClosed className="size-3.5 text-ink-3" aria-hidden />
                {t("chat.inProject", { name: project.name })}
                <button
                  type="button"
                  aria-label={t("chat.outsideProject")}
                  onClick={() => setParams({}, { replace: true })}
                  className="grid size-6 place-items-center rounded-full hover:bg-hover"
                >
                  <X className="size-3.5" />
                </button>
              </span>
            </div>
          )}

          <div className="order-last animate-rise sm:order-none">
            <Composer
              key={draftKey}
              draftKey={draftKey}
              autoFocus
              elevated
              placeholder={t("chat.placeholderNew")}
              onSend={start}
              onVoice={() => useApp.getState().set({ voiceFor: draftKey, voiceNewChatOptions: { model: pending, thinkingEffort: pendingEffort } })}
              modelSlot={
                <ModelPicker
                  pending={pending}
                  onPending={(m) => useApp.getState().setPendingModel(draftKey, m)}
                  pendingEffort={pendingEffort}
                  onPendingEffort={(e) => useApp.getState().setPendingEffort(draftKey, e)}
                />
              }
            />
          </div>

          <ul className="mb-4 grid animate-rise items-stretch gap-2.5 sm:mt-6 sm:mb-0 sm:grid-cols-2" aria-label={t("chat.examplesAria")}>
            {EXAMPLES.map((ex) => {
              const title = t(ex.titleKey);
              const prompt = t(ex.promptKey);
              return (
                <li key={ex.titleKey} className="flex">
                  <button
                    type="button"
                    onClick={() => void start(prompt)}
                    className="group relative flex h-full w-full items-start gap-3.5 rounded-2xl border border-line/80 bg-surface/90 px-4 py-3.5 pr-9 text-left shadow-[0_1px_2px_rgba(15,23,42,0.03)] transition-[transform,border-color,box-shadow,background-color] duration-200 ease-out hover:-translate-y-0.5 hover:border-accent/45 hover:bg-surface hover:shadow-[0_10px_24px_-12px_rgba(31,111,235,0.22)] active:translate-y-0"
                  >
                    <span
                      className={cn(
                        "mt-0.5 grid size-9 shrink-0 place-items-center rounded-xl transition-transform duration-200 group-hover:scale-[1.04]",
                        ex.tint,
                      )}
                    >
                      <ex.icon className="size-4.5" strokeWidth={1.85} aria-hidden />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block text-[0.9375rem] leading-snug font-medium text-ink">{title}</span>
                      <span className="mt-0.5 line-clamp-2 block text-[0.8125rem] leading-snug text-ink-3">{t(ex.detailKey)}</span>
                    </span>
                    <ArrowRight
                      className="pointer-events-none absolute top-3.5 right-3.5 size-3.5 -translate-x-1 text-accent opacity-0 transition-all duration-200 group-hover:translate-x-0 group-hover:opacity-100 group-focus-visible:translate-x-0 group-focus-visible:opacity-100"
                      aria-hidden
                    />
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      </div>
    </div>
  );
}

// ---------- An existing conversation ----------

function Conversation({ chatId }: { chatId: string }) {
  const t = useT();
  const chat = useApp((s) => s.chats.find((c) => c.id === chatId));
  const messages = useApp((s) => s.messages[chatId] ?? EMPTY);
  const loaded = useApp((s) => Boolean(s.loaded[chatId]));
  const project = useApp((s) => s.projects.find((p) => p.id === chat?.projectId));
  const memoryOn = useApp((s) => s.settings.memoryEnabled);
  const activityPanelOpen = useApp((s) => s.activityPanelOpen);
  const artifactOpen = useApp((s) => Boolean(s.artifactId && s.artifacts.some((a) => a.id === s.artifactId)));
  const activityShown = activityPanelOpen && !artifactOpen;
  const [missing, setMissing] = useState(false);
  const [movingProject, setMovingProject] = useState(false);
  const [scheduling, setScheduling] = useState(false);
  const { scroller, atBottom, onScroll, jumpToLatest, followOnSend } = useChatScroll(chatId, loaded, messages);

  useEffect(() => {
    let cancelled = false;
    void useApp
      .getState()
      .loadChat(chatId)
      .then((found) => !cancelled && setMissing(!found));
    return () => {
      cancelled = true;
    };
  }, [chatId]);

  if (missing) {
    return (
      <div data-decision-view className="flex h-full flex-col">
        <header className="flex h-14 shrink-0 items-center px-3">
          <NavToggle />
        </header>
        <div className="mx-auto w-full max-w-md px-6 pt-[18vh]">
          <EmptyState
            icon={<MessageSquareDashed className="size-5" />}
            title={t("chat.missingTitle")}
            action={
              <Link to="/">
                <Button variant="primary">{t("chat.startNew")}</Button>
              </Link>
            }
          >
            {t("chat.missingBody")}
          </EmptyState>
        </div>
      </div>
    );
  }

  const running = Boolean(chat?.running);
  const send = async (text: string, attachments: Attachment[]) => {
    followOnSend();
    return (await useApp.getState().send(chatId, text, { attachments })) !== null;
  };

  return (
    <div data-decision-view className="flex h-full min-w-0">
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center gap-1 border-b border-line px-3">
          <NavToggle />
          <div className="flex min-w-0 flex-1 items-center gap-2.5 px-2">
            <h1 className="truncate text-[0.9375rem] font-medium text-ink">{chat?.title ?? t("chat.defaultTitle")}</h1>
            {project && (
              <Link to={`/projects/${project.id}`} className="hidden shrink-0 items-center gap-1.5 rounded-full bg-sunken px-2.5 py-1 text-xs text-ink-2 hover:text-ink sm:inline-flex">
                <FolderClosed className="size-3" aria-hidden />
                <span className="max-w-40 truncate">{project.name}</span>
              </Link>
            )}
            {chat && (chat.memoryPaused || !memoryOn) && (
              <Tip label={memoryOn ? t("chat.memoryPausedTip") : t("chat.memoryOffTip")}>
                <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-sunken px-2.5 py-1 text-xs text-ink-2">
                  <BrainCircuit className="size-3" aria-hidden />
                  <span className="hidden sm:inline">{t("chat.notRemembered")}</span>
                </span>
              </Tip>
            )}
            {running && (
              <button
                type="button"
                role="status"
                onClick={() => useApp.getState().openActivityPanel({ chatId })}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-1 text-xs text-ink-3 transition-colors hover:bg-hover hover:text-ink"
              >
                <Dot tone={chat?.waiting ? "warn" : "accent"} pulse={!chat?.waiting} />
                <span className="hidden sm:inline">{chat?.waiting ? t("nav.waitingForYou") : t("nav.working")}</span>
              </button>
            )}
          </div>
          {chat && !chat.todayRunId && messages.length > 0 && (
            <IconButton
              label={t("chatMenu.turnIntoSchedule")}
              size="md"
              disabled={running}
              onClick={() => setScheduling(true)}
            >
              <CalendarClock className="size-4.5" />
            </IconButton>
          )}
          {chat && !chat.todayRunId && (
            <IconButton
              label={project ? t("chatMenu.changeProject") : t("chatMenu.moveToProject")}
              size="md"
              active={Boolean(project)}
              onClick={() => setMovingProject(true)}
            >
              <FolderInput className="size-4.5" />
            </IconButton>
          )}
          {chat && !chat.todayRunId && <ChatMenu chat={chat} size="md" />}
          {chat?.todayRunId && <Link to="/today" className="rounded-lg px-3 py-2 text-sm font-medium text-accent hover:bg-accent-soft">{t("nav.today")}</Link>}
          <IconButton
            label={activityShown ? t("chat.activity.hidePanel") : t("chat.activity.showPanel")}
            size="md"
            active={activityShown}
            onClick={() => useApp.getState().toggleActivityPanel()}
            className="relative"
          >
            {activityShown ? <PanelRightClose className="size-4.5" /> : <PanelRight className="size-4.5" />}
            {running && !activityShown && (
              <span className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-accent" aria-hidden />
            )}
          </IconButton>
        </header>

        <div className="relative min-h-0 flex-1">
          <div ref={scroller} onScroll={onScroll} className="chat-scroll-fade relative h-full overflow-x-hidden overflow-y-auto" tabIndex={-1}>
            <div className="mx-auto w-full max-w-[46rem] space-y-6 px-4 pt-6 pb-14 sm:px-6" aria-live="polite" aria-relevant="additions">
              {!loaded && (
                <div className="grid place-items-center pt-24">
                  <Spinner />
                </div>
              )}
              {messages.map((m) => (
                <MessageView key={m.id} message={m} />
              ))}
            </div>
          </div>
          <button
            type="button"
            aria-label={t("chat.jumpLatest")}
            onClick={jumpToLatest}
            className={cn(
              "absolute bottom-3 left-1/2 grid size-9 -translate-x-1/2 place-items-center rounded-full border border-line-strong bg-raised/92 text-ink-2 shadow-float backdrop-blur-md transition-[opacity,transform,filter,color] duration-250 ease-out hover:text-ink",
              atBottom ? "pointer-events-none translate-y-2 scale-95 opacity-0 blur-[3px]" : "translate-y-0 scale-100 opacity-100 blur-0",
            )}
            tabIndex={atBottom ? -1 : 0}
          >
            <ArrowDown className="size-4.5" />
          </button>
        </div>

        <div className="safe-b shrink-0">
          <div className="mx-auto w-full max-w-[46rem] px-3 pb-3 sm:px-6 sm:pb-5">
            {chat?.todayRunId ? (
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line py-2 text-sm text-ink-2">
                <p>{t("today.transcript")}</p>
                {running && <Button onClick={() => void attempt(() => api.stop(chatId))}>{t("common.stop")}</Button>}
              </div>
            ) : <Composer
              draftKey={chatId}
              autoFocus
              running={running}
              placeholder={t("chat.placeholderReply")}
              onSend={send}
              onStop={() => void attempt(() => api.stop(chatId))}
              onVoice={() => useApp.getState().set({ voiceFor: chatId })}
              modelSlot={<ModelPicker chat={chat} />}
            />}
          </div>
        </div>
      </div>
      {activityShown && (
        <Suspense fallback={null}>
          <AgentActivityPanel
            chat={chat}
            messages={messages}
            open={activityShown}
            onClose={() => useApp.getState().closeActivityPanel()}
          />
        </Suspense>
      )}
      {chat && movingProject && <MoveChatToProjectModal chat={chat} onClose={() => setMovingProject(false)} />}
      {chat && scheduling && (
        <Suspense fallback={null}>
          <ChatToScheduleModal chat={chat} onClose={() => setScheduling(false)} />
        </Suspense>
      )}
    </div>
  );
}

export function ChatPage() {
  const { chatId } = useParams();
  return chatId ? <Conversation key={chatId} chatId={chatId} /> : <NewChat />;
}
