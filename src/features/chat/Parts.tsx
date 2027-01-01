import { SaveMemoryChip } from "@/features/memory/SaveMemoryChip";
import { otherAppAccessLabel } from "@/features/connections/shared";
import { isBrowserModelSwitch } from "@/features/voice/voiceApproval";
import { sendApproval } from "@/lib/disclosureDecision";
import { acceptDecisionClick } from "@/lib/decisionGuard";
import { ErrorBoundary, lazyImport } from "@/design/ErrorBoundary";
import { AppIcon, ArtifactIcon } from "@/design/icons";
import { Button, buttonClass, cn, Segmented, StatusPill } from "@/design/ui";
import { rememberApproval, type RememberChoice } from "@/lib/webApproval";
import { api } from "@/lib/api";
import { useDockHere } from "@/lib/dock-link";
import { useT } from "@/lib/i18n";
import { hasArtifactRenderer, PluginArtifactInline } from "@/lib/pluginUi";
import { safeExternalUrl } from "@/lib/safeUrl";
import { attempt, useApp } from "@/lib/store";
import { isFollowUp } from "@shared/chat";
import type { ApprovalPart, ArtifactPart, ChatMessage, ConnectPart, LinkPart, MemoryPart } from "@shared/types";
import { Brain, Check, CircleAlert, CircleSlash, Play, Undo2, X } from "lucide-react";
import { Suspense, useState } from "react";
import { Link, Navigate, useInRouterContext } from "react-router";
import { resolveApprovalPresentation } from "./approvalPresentation";
import { ApprovalCardBody } from "./ApprovalCardBody";
import { ApprovalConsent } from "./ApprovalConsent";
import { ApprovalPermissionChoice } from "./ApprovalPermissionChoice";
import { ScheduleApprovalDetails } from "./ScheduleApprovalDetails";
import { AudioPlayer } from "./AudioPlayer";
import { useAudioUrl } from "./useAudioUrl";

const FileCover = lazyImport(() => import("@/features/files/FileCover"), m => m.FileCover);

// ---------- Review before acting ----------

export function ApprovalCard({ part, chatId }: { part: ApprovalPart; chatId: string }) {
  const t = useT();
  const connection = useApp((s) => s.connections.find((c) => c.app === part.app));
  const [remember, setRemember] = useState<RememberChoice>(false);
  const [busy, setBusy] = useState<"approve" | "deny" | null>(null);

  const decide = async (button: HTMLElement, decision: "approve" | "deny", focusComposer = false, choice = remember) => {
    if (busy !== null || !acceptDecisionClick(button, part.id)) return;
    setBusy(decision);
    const ok = await attempt(() => sendApproval(chatId, part, { decision, via: "click", ...(decision === "approve" ? rememberApproval(choice) : {}) }));
    if (!ok || part.app === "browser") setBusy(null);
    if (focusComposer) document.getElementById("composer-input")?.focus();
  };

  if (part.status !== "pending") {
    if (isBrowserModelSwitch(part)) {
      return <p className="py-1 text-[0.875rem] text-ink-3">
        {part.status === "approved" ? t("browser.modelSwitch.switched") : t("browser.modelSwitch.kept")}
        {part.status === "approved" && part.account && <> · <bdi>{part.account}</bdi></>}
      </p>;
    }
    const text = part.status === "approved" ? t("parts.approval.approved") : part.status === "denied" ? t("parts.approval.denied") : t("parts.approval.expired");
    return (
      <div className="min-w-0 py-1 text-[0.875rem] text-ink-3">
        <p className="flex items-center gap-2">
          {part.status === "approved" ? <Check className="size-3.5 shrink-0 text-ok" strokeWidth={2.5} aria-hidden /> : <CircleSlash className="size-3.5 shrink-0" aria-hidden />}
          <span className="shrink-0">{text}</span>
          <span aria-hidden>·</span>
          <span className="truncate">{[part.title, part.account ?? part.fields[0]?.value].filter(Boolean).join(" · ")}</span>
        </p>
        {part.status === "approved" && <ApprovalConsent approval={part} />}
      </div>
    );
  }

  const presentation = resolveApprovalPresentation(part, connection, t);

  return (
    <section data-hands="" data-pending-review={part.id} aria-label={part.title} className="my-2 animate-rise overflow-hidden rounded-2xl bg-surface">
      <header className="flex items-start gap-3 px-4 pt-4">
        <AppIcon app={part.app} size="sm" />
        <div className="min-w-0 flex-1">
          <h3 className="font-medium text-ink [overflow-wrap:anywhere]">{part.title}</h3>
          {presentation.accountLabel && (
            <p className="text-[0.875rem] break-words [overflow-wrap:anywhere] text-ink-3">{presentation.accountLabel}</p>
          )}
          {presentation.isLocalComputer && (
            <p className="text-[0.875rem] break-words [overflow-wrap:anywhere] text-ink-3">{t("parts.approval.onComputer")}</p>
          )}
        </div>
        {isBrowserModelSwitch(part)
          ? <span className="max-w-[42%] shrink-0 rounded-md bg-sunken px-2.5 py-1 text-center text-xs font-medium text-ink-2">{t("common.optional")}</span>
          : <span className="max-w-[42%] shrink-0 rounded-md bg-warn-soft px-2.5 py-1 text-center text-xs font-medium text-warn">{t("parts.approval.needsOk")}</span>}
      </header>

      <ApprovalCardBody part={part} />

      <footer className="mt-4 flex flex-col gap-3 border-t border-line bg-bg/40 px-4 py-3">
        {presentation.showPermissionChoice && (
          <ApprovalPermissionChoice part={part} label={presentation.alwaysChoiceLabel} value={remember} onChange={setRemember} disabled={busy !== null} />
        )}
        <div className="grid grid-cols-2 gap-2 [&>button]:h-auto [&>button]:min-h-11 [&>button]:min-w-0 [&>button]:px-2 [&>button]:py-2 [&>button]:whitespace-normal [&>button]:[overflow-wrap:anywhere] sm:flex sm:flex-wrap sm:[&>button]:px-4">
          <Button variant="primary"
            loading={busy === "approve"} disabled={busy !== null} onClick={e => decide(e.currentTarget, "approve")}>
            {presentation.yesLabel}
          </Button>
          <Button variant="secondary" loading={busy === "deny"} disabled={busy !== null} onClick={e => decide(e.currentTarget, "deny")}>
            {presentation.noLabel}
          </Button>
          {presentation.secondaryAlwaysButtonLabel ? (
            <Button className="col-span-2" disabled={busy !== null} onClick={e => decide(e.currentTarget, "approve", false, true)}>
              {presentation.secondaryAlwaysButtonLabel}
            </Button>
          ) : null}
          {presentation.showAskChanges && (
            <Button className="col-span-2" disabled={busy !== null} onClick={e => decide(e.currentTarget, "deny", true)}>
              {t("parts.approval.askChanges")}
            </Button>
          )}
        </div>
      </footer>
    </section>
  );
}

// ---------- Connect an app, then carry on ----------

export function ConnectCard({ part, chatId }: { part: ConnectPart; chatId: string }) {
  const t = useT();
  const connection = useApp((s) => s.connections.find((c) => c.app === part.app));
  const [busy, setBusy] = useState(false);
  const name = connection?.name ?? t("parts.approval.thisApp");

  if (part.status !== "pending") {
    return (
      <p className="flex items-center gap-2 py-1 text-[0.875rem] text-ink-3">
        {part.status === "connected" ? <Check className="size-3.5 text-ok" strokeWidth={2.5} aria-hidden /> : <CircleSlash className="size-3.5" aria-hidden />}
        {part.status === "connected"
          ? t("parts.connect.connected", { name })
          : part.status === "dismissed"
            ? t("parts.connect.skipped", { name })
            : t("parts.approval.expired")}
      </p>
    );
  }

  const action =
    connection?.state === "disabled"
      ? t("parts.connect.turnOn", { name })
      : connection?.state === "needs-attention"
        ? t("parts.connect.reconnect", { name })
        : t("parts.connect.connect", { name });

  return (
    <section data-pending-review={part.id} aria-label={action} className="my-2 flex animate-rise flex-col gap-4 rounded-2xl bg-surface p-4 sm:flex-row sm:items-center">
      <div className="flex min-w-0 flex-1 items-start gap-3">
        <AppIcon app={part.app} />
        <div className="min-w-0">
          <h3 className="font-medium text-ink">{part.reason}</h3>
          <p className="mt-0.5 text-[0.875rem] text-ink-3">{t("parts.connect.resumeHint")}</p>
        </div>
      </div>
      <div className="flex flex-wrap gap-2 sm:shrink-0">
        <Button variant="primary" disabled={busy} onClick={() => useApp.getState().set({ connectApp: part.app })}>
          {action}
        </Button>
        <Button
          variant="ghost"
          disabled={busy}
          onClick={async (e) => {
            if (busy || !acceptDecisionClick(e.currentTarget, part.id)) return;
            setBusy(true);
            const ok = await attempt(() => api.decide(chatId, { partId: part.id, decision: "dismiss" }));
            if (!ok) setBusy(false);
          }}
        >
          {t("common.notNow")}
        </Button>
      </div>
    </section>
  );
}

const OTHER_APP_SLUG_RE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;

/** A page the person needs to open, such as a provider's sign-in page or an Other-app setup card. */
export function LinkCard({ part, inVoice, onDismiss }: { part: LinkPart; inVoice?: boolean; onDismiss?: () => void }) {
  const t = useT();
  const otherApp = part.otherApp && OTHER_APP_SLUG_RE.test(part.otherApp.id) ? part.otherApp : undefined;
  const savedOtherApp = useApp((s) => (otherApp ? s.otherApps.find((a) => a.id === otherApp.id) : undefined));
  if (otherApp) {
    return (
      <section aria-label={part.title} className="my-2 flex animate-rise flex-col gap-4 rounded-2xl bg-surface p-4 text-left sm:flex-row sm:items-center">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <AppIcon app={part.app ?? "composio"} />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="font-medium text-ink [overflow-wrap:anywhere]">{part.title}</h3>
              <span className="rounded-md bg-sunken px-1.5 py-0.5 font-mono text-[0.75rem] text-ink-3">{otherApp.id}</span>
              {savedOtherApp && (
                <span className="rounded-md bg-sunken px-1.5 py-0.5 text-[0.75rem] font-medium text-ink-2">
                  {otherAppAccessLabel(savedOtherApp.id, savedOtherApp.access)}
                </span>
              )}
            </div>
            {part.note && <p className="mt-0.5 text-[0.875rem] [overflow-wrap:anywhere] text-ink-3">{part.note}</p>}
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Button
            variant="primary"
            onClick={() => useApp.getState().set({ setupOtherApp: otherApp })}
          >
            {part.actionLabel || t("parts.link.setupApp")}
          </Button>
          {!inVoice && (
            <Link
              to={`/connections?otherApp=${encodeURIComponent(otherApp.id)}`}
              className="inline-flex h-10 items-center justify-center rounded-xl px-3 text-sm font-medium text-ink-2 hover:bg-hover hover:text-ink"
            >
              {t("parts.link.openConnections")}
            </Link>
          )}
          {inVoice && onDismiss && (
            <Button variant="ghost" onClick={onDismiss}>
              {t("common.done")}
            </Button>
          )}
        </div>
      </section>
    );
  }
  const safeHref = safeExternalUrl(part.url);
  const host = safeHref ? new URL(safeHref).host : null;
  return (
    <section aria-label={part.title} className="my-2 flex animate-rise flex-col gap-4 rounded-2xl bg-surface p-4 sm:flex-row sm:items-center">
      <div className="flex min-w-0 flex-1 items-start gap-3">
        <AppIcon app={part.app ?? "composio"} />
        <div className="min-w-0">
          <h3 className="font-medium text-ink [overflow-wrap:anywhere]">{part.title}</h3>
          {host && <p className="mt-0.5 font-mono text-xs text-ink-2 [overflow-wrap:anywhere]">{host}</p>}
          {part.note && <p className="mt-0.5 text-[0.875rem] [overflow-wrap:anywhere] text-ink-3">{part.note}</p>}
        </div>
      </div>
      {safeHref && (
        <a href={safeHref} target="_blank" rel="noreferrer noopener" className="btn-primary inline-flex h-10 shrink-0 items-center justify-center gap-2 rounded-xl px-4 text-sm font-semibold">
          {t("parts.link.open")}
        </a>
      )}
    </section>
  );
}

// ---------- Files and memory ----------

/** Whether a result is open, and what its button does when this chat is in a dock. */
function useOpenState({ artifactId: id, panel }: ArtifactPart) {
  const t = useT();
  const beside = useApp((s) => s.artifactId === id);
  const files = useDockHere((s) => s.dock?.files);
  const docked = !!files && [...files.values()].includes(id);
  const label = docked ? "canvas.show" : panel && files?.has(panel.panelId) ? "canvas.showVersion" : "canvas.addHere";
  return { open: beside || docked, action: files && t(label) };
}

/** A recording: played right here in the chat, with the words one tap away. */
function AudioCard({ part }: { part: ArtifactPart }) {
  const t = useT();
  const { open, action } = useOpenState(part);
  const exists = useApp((s) => s.artifacts.some((a) => a.id === part.artifactId));
  const { src, refresh } = useAudioUrl(part.artifactId, exists);
  return (
    <div className={cn("my-2 w-full max-w-md rounded-2xl bg-surface p-3", open && "outline-2 outline-accent")}>
      <div className="flex items-center gap-3.5">
        <ArtifactIcon kind="audio" />
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium text-ink">{part.title}</span>
          <span className="block text-[0.875rem] text-ink-3">{part.subtitle}</span>
        </span>
        {exists && (
          <button
            type="button"
            onClick={() => useApp.getState().openArtifact(part.artifactId)}
            className="rounded-lg px-2 py-1.5 text-sm font-medium text-ink-2 hover:bg-hover hover:text-ink"
          >
            {action ?? (open ? t("common.open") : t("parts.audio.transcript"))}
          </button>
        )}
      </div>
      {exists ? (
        // Loaded only when played, so a long chat does not fetch every recording.
        <AudioPlayer preload="none" src={src} onExpired={refresh} className="mt-3 h-10 w-full" aria-label={t("artifact.playAudio", { title: part.title })} />
      ) : (
        <p className="mt-2.5 text-[0.875rem] text-ink-3">{t("parts.audio.missing")}</p>
      )}
    </div>
  );
}

export function ArtifactCard({ part }: { part: ArtifactPart }) {
  const t = useT();
  const { open, action } = useOpenState(part);
  const artifact = useApp((s) => s.artifacts.find((a) => a.id === part.artifactId));
  if (part.kind === "audio") return <AudioCard part={part} />;
  // What went into a dock panel is shown there, so the chat only says so.
  if (artifact && !part.panel && hasArtifactRenderer(part.kind, "Inline")) {
    return (
      <ErrorBoundary compact resetKey={artifact.id}>
        <PluginArtifactInline
          artifact={artifact}
          part={part}
          open={open}
          action={action}
          onExpand={() => useApp.getState().openArtifact(part.artifactId)}
        />
      </ErrorBoundary>
    );
  }
  return (
    <button
      type="button"
      onClick={() => useApp.getState().openArtifact(part.artifactId, part.panel?.panelId)}
      className={cn("uc-tile uc-tile-live group my-2 block w-full max-w-md text-left", open && "outline-2 outline-accent")}
    >
      {artifact && !part.panel && (
        <ErrorBoundary compact resetKey={artifact.id}>
          <Suspense fallback={<span className="block h-36" />}>
            <FileCover artifact={artifact} className="aspect-auto h-36 rounded-none" />
          </Suspense>
        </ErrorBoundary>
      )}
      <span className="flex items-center gap-3 p-3">
        {(!artifact || part.panel) && <ArtifactIcon kind={part.kind} />}
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium text-ink">{part.title}</span>
          <span className="block text-[0.875rem] text-ink-3">{part.panel ? t("canvas.changedHere") : part.subtitle}</span>
        </span>
        <span className="text-sm font-medium text-accent">{action ?? (open ? t("common.open") : t("common.view"))}</span>
      </span>
    </button>
  );
}

export function MemoryChip({ part }: { part: MemoryPart }) {
  const t = useT();
  const liveSuggestion = useApp((s) =>
    part.suggestionId ? s.memorySuggestions.find((x) => x.id === part.suggestionId) : undefined,
  );
  const projects = useApp((s) => s.projects);
  const chats = useApp((s) => s.chats);
  const [scope, setScope] = useState<"personal" | "project">(liveSuggestion?.scope ?? part.scope);
  const [busy, setBusy] = useState(false);

  if (part.status === "removed") {
    return (
      <p className="flex items-center gap-2 py-1 text-[0.875rem] text-ink-3">
        <CircleSlash className="size-3.5" aria-hidden />
        {t("parts.memory.removed")}
      </p>
    );
  }
  if (part.status === "dismissed") {
    return (
      <p className="flex items-center gap-2 py-1 text-[0.875rem] text-ink-3">
        <CircleSlash className="size-3.5" aria-hidden />
        {t("parts.memory.dismissed")}
      </p>
    );
  }
  if (part.status === "suggested" && part.suggestionId) {
    const contextProjectId =
      liveSuggestion?.projectId ??
      part.projectId ??
      (liveSuggestion?.sourceChatId
        ? chats.find((c) => c.id === liveSuggestion.sourceChatId)?.projectId ?? undefined
        : undefined);
    const contextProject = contextProjectId ? projects.find((p) => p.id === contextProjectId) : undefined;
    const text = liveSuggestion?.text ?? part.text;
    const activeScope = contextProject ? scope : "personal";
    const external = liveSuggestion?.fromExternalContext ?? part.fromExternalContext;
    const suggestionId = part.suggestionId;
    const sourceNotePath = liveSuggestion?.sourceNotePath ?? part.sourceNotePath;

    if (sourceNotePath) {
      return (
        <div className="my-1.5">
          <SaveMemoryChip
            suggestion={{
              id: suggestionId,
              text,
              scope: activeScope,
              projectId: contextProject?.id,
              sourceNotePath,
            }}
          />
        </div>
      );
    }

    const saveSuggestion = async () => {
      setBusy(true);
      const saved = await attempt(() =>
        api.acceptMemorySuggestion(suggestionId, {
          scope: activeScope,
          projectId: activeScope === "project" ? contextProject?.id ?? null : null,
        }),
      );
      setBusy(false);
      if (saved) {
        useApp.setState((s) => ({
          memorySuggestions: s.memorySuggestions.filter((x) => x.id !== suggestionId),
          memories: s.memories.some((m) => m.id === saved.id) ? s.memories : [saved, ...s.memories],
        }));
      }
    };

    const dismissSuggestion = async () => {
      setBusy(true);
      const res = await attempt(() => api.dismissMemorySuggestion(suggestionId));
      setBusy(false);
      if (res) {
        useApp.setState((s) => ({
          memorySuggestions: s.memorySuggestions.filter((x) => x.id !== suggestionId),
        }));
      }
    };

    return (
      <div className="my-1.5 w-full max-w-md rounded-xl bg-surface p-3 text-[0.875rem]">
        <div className="flex flex-wrap items-center gap-2">
          <Brain className="size-4 shrink-0 text-accent" aria-hidden />
          <span className="font-medium text-ink">{t("parts.memory.suggested")}</span>
          {external && (
            <StatusPill tone="warn" dot={false}>
              {t("memory.suggestions.fromExternal")}
            </StatusPill>
          )}
        </div>
        <p className="mt-1.5 text-sm leading-relaxed text-ink [overflow-wrap:anywhere]">{text}</p>
        {contextProject && (
          <div className="mt-2.5 flex flex-wrap items-center gap-2">
            <Segmented<"personal" | "project">
              label={t("memory.addModal.scopeLabel")}
              value={activeScope}
              onChange={setScope}
              disabled={busy}
              options={[
                { value: "personal", label: t("memory.suggestions.scopePersonal") },
                { value: "project", label: contextProject.name },
              ]}
            />
          </div>
        )}
        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          <Button
            variant="primary"
            size="sm"
            icon={<Check className="size-3.5" aria-hidden />}
            loading={busy}
            onClick={() => void saveSuggestion()}
          >
            {t("common.save")}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            icon={<X className="size-3.5" aria-hidden />}
            disabled={busy}
            onClick={() => void dismissSuggestion()}
          >
            {t("memory.suggestions.dismiss")}
          </Button>
        </div>
      </div>
    );
  }
  return (
    <div className="my-1.5 flex max-w-md items-start gap-2.5 rounded-xl bg-accent-soft py-2 pr-2 pl-3 text-[0.875rem]">
      <Brain className="mt-0.5 size-4 shrink-0 text-accent" aria-hidden />
      <p className="min-w-0 flex-1 text-ink [overflow-wrap:anywhere]">
        <span className="font-medium">{part.status === "updated" ? t("parts.memory.updated") : t("parts.memory.saved")}</span> <span className="text-ink-2">{part.text}</span>
      </p>
      <button
        type="button"
        onClick={() => void attempt(() => api.deleteMemory(part.memoryId))}
        className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg px-2 font-medium text-accent hover:bg-hover"
      >
        <Undo2 className="size-3.5" aria-hidden />
        {t("common.undo")}
      </button>
    </div>
  );
}

// ---------- When a reply fails or needs approval ----------

export function ErrorNavButton({ to, label, variant = "secondary", onClick }: { to: string; label: string; variant?: "primary" | "secondary"; onClick?: () => void }) {
  const inRouter = useInRouterContext();
  const className = buttonClass({ variant, size: "sm" });
  return inRouter ? (
    <Link to={to} className={className} onClick={onClick}>
      {label}
    </Link>
  ) : (
    <a href={to} className={className} onClick={onClick}>
      {label}
    </a>
  );
}

/** Opens a new chat with the unsent request in the composer, so the person can edit it before sending. */
function ContinueInNewChat({ chatId }: { chatId: string }) {
  const t = useT();
  const projectId = useApp((s) => s.chats.find((c) => c.id === chatId)?.projectId);
  const carryRequest = () => {
    const app = useApp.getState();
    const request = app.messages[chatId]?.findLast((m) => m.role === "user")?.text ?? "";
    const key = projectId ? `new:${projectId}` : "new";
    const draft = app.drafts[key] ?? "";
    if (!request || draft.includes(request)) return;
    app.setDraft(key, draft.trim() ? `${draft}\n${request}` : request, app.chats.find((c) => c.id === chatId)?.temporary);
  };
  return <ErrorNavButton variant="primary" to={projectId ? `/?project=${projectId}` : "/"} label={t("nav.newChat")} onClick={carryRequest} />;
}

/** Repeats the run behind a message. A Today run is repeated in a new chat, so open it there. */
function useRetry(chatId: string) {
  const [busy, setBusy] = useState(false);
  const [opened, setOpened] = useState<string>();
  const inRouter = useInRouterContext();
  // A task runs again only until something else is asked in its chat. Then that is tried again, as a chat message.
  const followUp = useApp(s => isFollowUp(s.messages[chatId] ?? []));
  const retry = async () => {
    setBusy(true);
    try {
      setOpened((await attempt(() => api.retry(chatId)))?.chatId);
    } finally {
      setBusy(false);
    }
  };
  return { busy, retry, followUp, redirect: opened && inRouter ? <Navigate to={`/chat/${opened}`} /> : null };
}

export function ErrorNote({ message }: { message: ChatMessage }) {
  const t = useT();
  const { busy, retry, followUp, redirect } = useRetry(message.chatId);
  const today = useApp((s) => s.chats.find(c => c.id === message.chatId)?.todayRunId);
  const isScheduledChat = useApp((s) => Boolean(s.chats.find((c) => c.id === message.chatId)?.scheduledTaskId));
  const showTechnicalDetails = useApp((s) => s.settings.showTechnicalDetails);
  if (!message.error) return null;
  const { title, detail, stage, hint, technicalDetails, action, secondaryAction } = message.error;
  if (redirect) return redirect;
  const manualRun = !today && !followUp && (action === "run-manual" || (action === "retry" && (isScheduledChat || secondaryAction === "schedules")));
  return (
    <div role="alert" className="my-2 rounded-2xl bg-bad-soft p-4">
      <p className="flex items-center gap-2 font-medium text-ink">
        <CircleAlert className="size-4 shrink-0 text-bad" aria-hidden />
        <span className="[overflow-wrap:anywhere]">{title}</span>
      </p>
      {stage && <p className="mt-1 text-xs font-medium text-ink-3 [overflow-wrap:anywhere]">{stage}</p>}
      <p className="mt-1 text-sm text-ink-2 [overflow-wrap:anywhere]">{detail}</p>
      {hint && (
        <p className="mt-2.5 rounded-xl bg-surface/75 px-3 py-2 text-xs leading-relaxed text-ink-2 [overflow-wrap:anywhere]">
          {hint}
        </p>
      )}
      {technicalDetails && (
        <details key={message.id} open={showTechnicalDetails} className="mt-1.5 text-xs text-ink-2">
          <summary className="cursor-pointer rounded py-1.5 font-medium outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-accent">
            {t("parts.technicalDetails")}
          </summary>
          <code className="mt-1 block leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">{technicalDetails}</code>
        </details>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {action === "model-settings" && (
          <Button
            size="sm"
            variant="primary"
            onClick={() =>
              useApp.getState().set({
                modelDialog: true,
                modelDialogProvider: message.model?.provider && message.model.provider !== "none" ? message.model.provider : null,
              })
            }
          >
            {t("parts.error.checkModel")}
          </Button>
        )}
        {!message.liveDelegation && action === "new-chat" && secondaryAction !== "schedules" && <ContinueInNewChat chatId={message.chatId} />}
        {!message.liveDelegation && action !== "new-chat" && <Button
          size="sm"
          variant={manualRun || (today && action !== "model-settings") ? "primary" : "secondary"}
          loading={busy}
          disabled={busy}
          icon={manualRun ? <Play className="size-3.5" aria-hidden /> : undefined}
          onClick={() => void retry()}
        >
          {manualRun ? t("parts.error.runManually") : t("common.tryAgain")}
        </Button>}
        {!today && secondaryAction === "schedules" && <ErrorNavButton to="/schedules" label={t("parts.error.openSchedules")} />}
        {secondaryAction === "connections" && <ErrorNavButton to="/connections" label={t("parts.error.openConnections")} />}
        {secondaryAction === "memory" && <ErrorNavButton to="/memory" label={t("nav.memory")} />}
        {secondaryAction === "folders" && <ErrorNavButton to="/settings?section=privacy" label={t("parts.error.openFolders")} />}
      </div>
    </div>
  );
}

export function ScheduleApprovalNote({ message }: { message: ChatMessage }) {
  const t = useT();
  const today = useApp((s) => s.chats.find(c => c.id === message.chatId)?.todayRunId);
  const { busy, retry, followUp, redirect } = useRetry(message.chatId);
  const [saving, setSaving] = useState(false);
  const approval = message.stoppedFor;
  if (redirect) return redirect;
  if (!approval) return null;
  const isFolderApproval = approval.app === "local-files" || approval.app === "notes";
  const hasConsent = Boolean(approval.remember || approval.oneTimeReason || approval.refused);
  return (
    <section
      role="status"
      aria-label={t(approval.savedConsent ? "parts.permission.stopped" : "schedules.status.needsApproval")}
      className="my-2 rounded-2xl bg-warn-soft p-4 text-sm [overflow-wrap:anywhere]"
    >
      <ScheduleApprovalDetails key={approval.permissionId} approval={approval} chatId={message.chatId}
        fallback={isFolderApproval ? "parts.scheduleApproval.folderHint" : "parts.scheduleApproval.hint"}
        disabled={busy} saving={saving} onSaving={setSaving} />
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {!message.liveDelegation && <Button size="sm" variant="primary" loading={busy} disabled={busy || saving} icon={<Play className="size-3.5" aria-hidden />} onClick={() => void retry()}>
          {t(today && !approval.savedConsent ? "parts.permission.review" : followUp ? "common.tryAgain" : "parts.error.runManually")}
        </Button>}
        {!hasConsent && (isFolderApproval ? (
          <ErrorNavButton to="/connections?scheduledAccess=1" label={t("parts.error.openScheduledPermissions")} />
        ) : (
          <ErrorNavButton to="/connections" label={t(approval.app === "model-provider" ? "disclosure.manageModelPermissions" : "parts.error.openConnections")} />
        ))}
        {!today && <ErrorNavButton to="/schedules" label={t("parts.error.openSchedules")} />}
      </div>
    </section>
  );
}
