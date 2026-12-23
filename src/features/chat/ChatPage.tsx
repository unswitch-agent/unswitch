import { resolveRequirement } from "@shared/connection-requirements";
import { starterPrompt } from "@/features/setup/starterJobs";
import { ChatMenu } from "@/app/ChatMenu";
import { NavToggle } from "@/app/Shell";
import { lazyImport } from "@/design/ErrorBoundary";
import { Button, cn, Dot, EmptyState, IconButton, Spinner, Tip } from "@/design/ui";
import { useOpenedDock } from "@/features/canvas/opened-dock";
import { api } from "@/lib/api";
import { greeting } from "@/lib/format";
import { useLocale, useT } from "@/lib/i18n";
import { attempt, useApp } from "@/lib/store";
import type { Attachment, ChatMessage } from "@shared/types";
import { ArrowDown, ArrowRight, BrainCircuit, CalendarClock, FolderClosed, FolderInput, MessageSquareDashed, PanelRight, PanelRightClose, X } from "lucide-react";
import { Suspense, useEffect, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { PendingPermission } from "./DispatchPermissions";
import { Composer } from "./Composer";
import { MessageView } from "./MessageView";
import { onReviewChat } from "./review-chat";
import { ModelPicker } from "./ModelPicker";
import { useChatScroll } from "./useChatScroll";

const MoveChatToProjectModal = lazyImport(() => import("@/features/projects/MoveChatModals"), (m) => m.MoveChatToProjectModal);
const AgentActivityPanel = lazyImport(() => import("./AgentActivityPanel"), (m) => m.AgentActivityPanel);
const ChatToScheduleModal = lazyImport(() => import("@/features/schedules/ScheduleTaskModal"), (m) => m.ChatToScheduleModal);

const EXAMPLES = [1, 2, 3, 4] as const;

const EMPTY: ChatMessage[] = [];

// ---------- A brand new chat ----------

function NewChat() {
  const t = useT();
  const locale = useLocale();
  const name = useApp((s) => s.settings.profileName);
  const today = useApp((s) => s.today);
  const connections = useApp(s => s.connections);
  const needsReview = useApp((s) => (s.jobs?.needsYou ?? 0) > 0);
  const projects = useApp((s) => s.projects);
  const [params, setParams] = useSearchParams();
  const project = projects.find((p) => p.id === params.get("project"));
  const navigate = useNavigate();
  const draftKey = project ? `new:${project.id}` : "new";
  const email = resolveRequirement("email", connections).ready.length > 0;
  const calendar = resolveRequirement("calendar", connections).ready.length > 0;
  const starter = project ? "work-document" : calendar || !email ? "prepare-meeting" : "catch-up-email";
  const sample = !project && !email && !calendar;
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
    <div className="flex h-full flex-col">
      <header className="flex h-14 shrink-0 items-center px-3">
        <NavToggle />
      </header>
      <div className="relative flex min-h-0 flex-1 flex-col overflow-y-auto">
        <div className="mx-auto flex w-full max-w-[44rem] flex-1 flex-col justify-center px-4 py-4 sm:px-6 sm:pb-[10vh]">
          <div className="mb-5 sm:mb-7">
            <h1 className="font-hero text-[1.75rem] leading-tight text-ink [overflow-wrap:anywhere] sm:text-[2.25rem]">{greeting(name, locale)}</h1>
            <p className="mt-2 text-base font-normal text-ink-2">{t("chat.subtitle")}</p>
            {!project && (needsReview || (today?.enabled && today.unread > 0)) && (
              <Link to="/today" className="mt-1 inline-flex min-h-11 items-center gap-2 text-sm font-medium text-accent hover:underline">
                {t("nav.today")} · {needsReview ? t("today.needs") : t("today.unread", { count: today?.unread ?? 0 })}
                <ArrowRight aria-hidden className="size-3.5" />
              </Link>
            )}
          </div>

          {project && (
            <div className="mb-3 flex">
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

          <div>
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

          <PendingPermission />
          <details className="mt-2 text-sm text-ink-2">
            <summary className="w-fit cursor-pointer py-3 font-medium hover:text-ink">{t("chat.examplesAria")}</summary>
            <ul className="divide-y divide-line">
              {[
                {
                  title: t(`starter.${starter}`),
                  detail: sample ? t("starter.samples") : t(`starter.${starter}.desc`),
                  prompt: starterPrompt(starter, sample, t),
                },
                ...EXAMPLES.map(id => ({
                  title: t(`chat.example${id}Title`),
                  detail: t(`chat.example${id}Detail`),
                  prompt: t(`chat.example${id}Prompt`),
                })),
              ].map(({ title, detail, prompt }) => (
                <li key={title}>
                  <button
                    type="button"
                    className="flex min-h-11 w-full items-center justify-between gap-3 rounded-lg px-2 py-3 text-left hover:bg-hover"
                    onClick={(event) => {
                      const app = useApp.getState();
                      const text = app.drafts[draftKey] ?? "";
                      app.setDraft(draftKey, text.trim() ? text + "\n" + prompt : prompt);
                      event.currentTarget.closest("details")?.removeAttribute("open");
                      document.getElementById("composer-input")?.focus();
                    }}
                  >
                    <span>
                      <span className="block text-[0.9375rem] font-medium text-ink">{title}</span>
                      <span className="mt-0.5 block text-[0.8125rem]">{detail}</span>
                    </span>
                    <ArrowRight aria-hidden className="size-4 shrink-0" />
                  </button>
                </li>
              ))}
            </ul>
          </details>
        </div>
      </div>
    </div>
  );
}

// ---------- An existing conversation ----------

/** `docked` is the compact form shown beside other panels in Canvas. */
export function Conversation({ chatId, docked = false }: { chatId: string; docked?: boolean }) {
  const t = useT();
  const chat = useApp((s) => s.chats.find((c) => c.id === chatId));
  const messages = useApp((s) => s.messages[chatId] ?? EMPTY);
  const pending = useApp(s => !s.pendingPermission?.chatId || s.pendingPermission.chatId === chatId ? s.pendingPermission : null);
  const voiceOpen = useApp(s => s.voiceFor !== null);
  const loaded = useApp((s) => Boolean(s.loaded[chatId]));
  const project = useApp((s) => s.projects.find((p) => p.id === chat?.projectId));
  const memoryOn = useApp((s) => s.settings.memoryEnabled);
  const activityPanelOpen = useApp((s) => s.activityPanelOpen);
  const artifactOpen = useApp((s) => Boolean(s.artifactId && s.artifacts.some((a) => a.id === s.artifactId)));
  const activityShown = activityPanelOpen && !artifactOpen;
  const [missing, setMissing] = useState(false);
  const [movingProject, setMovingProject] = useState(false);
  const [scheduling, setScheduling] = useState(false);
  const { scroller, atBottom, onScroll, jumpToLatest, followOnSend, readFrom } = useChatScroll(chatId, loaded, pending ?? messages);

  useEffect(() => onReviewChat(chatId, () => {
    const cards = scroller.current?.querySelectorAll<HTMLElement>("[data-pending-permission], article, [role=article]");
    const card = cards?.[cards.length - 1];
    if (card) readFrom(card);
  }), [chatId, readFrom, scroller]);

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

  useOpenedDock(chatId, messages, loaded, docked);

  if (missing) {
    return (
      <div data-decision-view className="flex h-full flex-col">
        {!docked && (
          <header className="flex h-14 shrink-0 items-center px-3">
            <NavToggle />
          </header>
        )}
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
  const showPermission = pending && !voiceOpen;
  const currentReply = showPermission && messages.findLast(m => m.role === "assistant" && m.status === "streaming");
  const reviewing = chat?.waiting === "approval" || !!pending;
  const waiting = !!chat?.waiting || !!pending;
  const send = async (text: string, attachments: Attachment[]) => {
    followOnSend();
    return (await useApp.getState().send(chatId, text, { attachments })) !== null;
  };

  return (
    <div data-decision-view className="flex h-full min-w-0">
      <div className="flex min-w-0 flex-1 flex-col">
        <header className={cn("flex shrink-0 items-center gap-1 border-b border-line", docked ? "h-11 px-1" : "h-14 px-3")}>
          {!docked && <NavToggle />}
          <div className="flex min-w-0 flex-1 items-center gap-2.5 px-2">
            <h1 className="truncate text-[0.9375rem] font-medium text-ink">{chat?.title ?? t("chat.defaultTitle")}</h1>
            {project && !docked && (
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
                <Dot tone={waiting ? "warn" : "accent"} pulse={!waiting} />
                <span className="hidden sm:inline">{waiting ? t("nav.waitingForYou") : t("nav.working")}</span>
              </button>
            )}
          </div>
          {reviewing && !atBottom && (
            <IconButton label={t("chat.jumpLatest")} size="md" onClick={jumpToLatest}>
              <ArrowDown aria-hidden className="size-4.5" />
            </IconButton>
          )}
          {!docked && chat && !chat.todayRunId && messages.length > 0 && (
            <IconButton
              label={t("chatMenu.turnIntoSchedule")}
              className={reviewing && !atBottom ? "hidden sm:inline-flex" : undefined}
              size="md"
              disabled={running}
              onClick={() => setScheduling(true)}
            >
              <CalendarClock className="size-4.5" />
            </IconButton>
          )}
          {!docked && chat && !chat.todayRunId && (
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
          <div ref={scroller} onScroll={onScroll} className={cn("relative h-full overflow-x-hidden overflow-y-auto", !reviewing && "chat-scroll-fade")} tabIndex={-1}>
            <div className="mx-auto w-full max-w-[46rem] space-y-6 px-4 pt-6 pb-6 sm:px-6" aria-live="polite" aria-relevant="additions">
              {!loaded && (
                <div className="grid place-items-center pt-24">
                  <Spinner />
                </div>
              )}
              {messages.map((m) => (
                <MessageView key={m.id} message={m} permission={m === currentReply ? pending : null} />
              ))}
              {showPermission && !currentReply && <PendingPermission chatId={pending.chatId} />}
            </div>
          </div>
          {!atBottom && !reviewing && (
            <button
              type="button"
              aria-label={t("chat.jumpLatest")}
              onClick={jumpToLatest}
              className="absolute bottom-3 left-1/2 grid size-10 -translate-x-1/2 place-items-center rounded-full border border-line-strong bg-raised text-ink-2 shadow-float hover:text-ink pointer-coarse:size-11"
            >
              <ArrowDown className="size-4.5" />
            </button>
          )}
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
              autoFocus={!docked}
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
            overlay={docked}
          />
        </Suspense>
      )}
      {chat && movingProject && (
        <Suspense fallback={null}>
          <MoveChatToProjectModal chat={chat} onClose={() => setMovingProject(false)} />
        </Suspense>
      )}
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
