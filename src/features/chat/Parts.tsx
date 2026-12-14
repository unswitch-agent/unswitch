import { accessLabel } from "@/features/connections/shared";
import { sendApproval } from "@/lib/disclosureDecision";
import { acceptDecisionClick } from "@/lib/decisionGuard";
import { ErrorBoundary } from "@/design/ErrorBoundary";
import { AppIcon, ArtifactIcon } from "@/design/icons";
import { Button, buttonClass, cn, Segmented, Spinner, StatusPill } from "@/design/ui";
import { rememberApproval, type RememberChoice } from "@/lib/webApproval";
import { api } from "@/lib/api";
import { type MessageKey, useT } from "@/lib/i18n";
import { hasArtifactRenderer, PluginArtifactInline } from "@/lib/pluginUi";
import { safeExternalUrl } from "@/lib/safeUrl";
import { attempt, useApp } from "@/lib/store";
import type { ActivityPart, ApprovalPart, ArtifactPart, ChatMessage, ConnectPart, LinkPart, MemoryPart } from "@shared/types";
import { BarChart3, Brain, Check, ChevronRight, CircleAlert, CircleSlash, FileText, Globe, Hourglass, Play, ShieldAlert, Undo2, X } from "lucide-react";
import { useState } from "react";
import { Link, useInRouterContext } from "react-router";
import { resolveApprovalPresentation } from "./approvalPresentation";
import { ApprovalCardBody } from "./ApprovalCardBody";
import { ApprovalConsent } from "./ApprovalConsent";
import { ApprovalPermissionChoice } from "./ApprovalPermissionChoice";
import { useAudioUrl } from "./useAudioUrl";

// ---------- Progress steps ----------

function StepIcon({ part }: { part: ActivityPart }) {
  if (part.app) return <AppIcon app={part.app} size="xs" />;
  const isWeb = part.tool === "web_search" || part.tool === "web_fetch" || part.tool === "WebSearch" || part.tool === "WebFetch";
  const Icon = isWeb ? Globe : part.tool === "show_visual" ? BarChart3 : part.tool.startsWith("create_") ? FileText : Brain;
  return (
    <span className="grid size-6 shrink-0 place-items-center rounded-md bg-sunken text-ink-2" aria-hidden>
      <Icon className="size-3.5" />
    </span>
  );
}

function StepStatus({ status }: { status: ActivityPart["status"] }) {
  if (status === "running") return <Spinner className="size-3.5 text-accent" />;
  if (status === "waiting") return <Hourglass className="size-3.5 text-warn" aria-hidden />;
  if (status === "done") return <Check className="size-3.5 text-ok" strokeWidth={2.5} aria-hidden />;
  if (status === "error") return <CircleAlert className="size-3.5 text-bad" aria-hidden />;
  return <CircleSlash className="size-3.5 text-ink-3" aria-hidden />;
}

const STATUS_KEY: Record<ActivityPart["status"], MessageKey> = {
  running: "parts.status.running",
  waiting: "parts.status.waiting",
  done: "parts.status.done",
  error: "parts.status.error",
  blocked: "parts.status.blocked",
};

export function ActivityRow({ part }: { part: ActivityPart }) {
  const t = useT();
  const alwaysOpen = useApp((s) => s.settings.showTechnicalDetails);
  const [open, setOpen] = useState(false);
  const expanded = open || alwaysOpen;
  const detail = part.status === "waiting" ? t("nav.waitingForYou") : part.summary;

  return (
    <div>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={expanded}
        className="group -mx-2 flex min-h-9 w-[calc(100%+1rem)] items-center gap-2.5 rounded-lg px-2 py-1 text-left text-sm transition-colors hover:bg-hover"
      >
        <StepIcon part={part} />
        <span className="min-w-0 flex-1 truncate">
          <span className={cn(part.status === "running" ? "text-ink" : "text-ink-2")}>{part.label}</span>
          {detail && <span className="text-ink-3"> · {detail}</span>}
        </span>
        <span className="sr-only">, {t(STATUS_KEY[part.status])}</span>
        <StepStatus status={part.status} />
        <ChevronRight className={cn("size-3.5 shrink-0 text-ink-3 opacity-0 transition-all group-hover:opacity-100 group-focus-visible:opacity-100", expanded && "rotate-90 opacity-100")} aria-hidden />
      </button>
      {expanded && (
        <div className="mt-1 mb-2 ml-8 animate-fade space-y-2 rounded-xl border border-line bg-sunken p-3 text-xs">
          <p className="text-ink-3">
            {t("parts.technicalDetails")} · <span className="font-mono">{part.tool}</span>
            {typeof part.trace?.durationMs === "number" && ` · ${Math.round(part.trace.durationMs)} ms`}
          </p>
          {part.trace?.args !== undefined && (
            <pre className="max-h-40 overflow-auto font-mono leading-relaxed whitespace-pre-wrap text-ink-2">{JSON.stringify(part.trace.args, null, 2)}</pre>
          )}
          {part.trace?.result && <pre className="max-h-48 overflow-auto border-t border-line pt-2 font-mono leading-relaxed whitespace-pre-wrap text-ink-2">{part.trace.result}</pre>}
        </div>
      )}
    </div>
  );
}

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
    const text = part.status === "approved" ? t("parts.approval.approved") : part.status === "denied" ? t("parts.approval.denied") : t("parts.approval.expired");
    return (
      <div className="min-w-0 py-1 text-[0.8125rem] text-ink-3">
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
    <section aria-label={part.title} className="my-2 animate-rise overflow-hidden rounded-2xl border border-line-strong bg-surface shadow-float">
      <header className="flex items-start gap-3 px-4 pt-4">
        <AppIcon app={part.app} size="sm" />
        <div className="min-w-0 flex-1">
          <h3 className="font-medium text-ink [overflow-wrap:anywhere]">{part.title}</h3>
          {presentation.accountLabel && (
            <p className="text-[0.8125rem] break-words [overflow-wrap:anywhere] text-ink-3">{presentation.accountLabel}</p>
          )}
          {presentation.isLocalComputer && (
            <p className="text-[0.8125rem] break-words [overflow-wrap:anywhere] text-ink-3">{t("parts.approval.onComputer")}</p>
          )}
        </div>
        <span className="max-w-[42%] shrink-0 rounded-full bg-warn-soft px-2.5 py-1 text-center text-xs font-medium text-warn">{t("parts.approval.needsOk")}</span>
      </header>

      <ApprovalCardBody part={part} />

      <footer className="mt-4 flex flex-col gap-3 border-t border-line bg-bg/40 px-4 py-3">
        {presentation.showPermissionChoice && (
          <ApprovalPermissionChoice part={part} label={presentation.alwaysChoiceLabel} value={remember} onChange={setRemember} disabled={busy !== null} />
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="primary" className="h-auto! min-h-10 max-w-full py-2 whitespace-normal!"
            loading={busy === "approve"} disabled={busy !== null} onClick={e => decide(e.currentTarget, "approve")}>
            {presentation.yesLabel}
          </Button>
          {presentation.secondaryAlwaysButtonLabel ? (
            <Button className="h-auto! min-h-10 max-w-full py-2 whitespace-normal!" disabled={busy !== null} onClick={e => decide(e.currentTarget, "approve", false, true)}>
              {presentation.secondaryAlwaysButtonLabel}
            </Button>
          ) : null}
          {presentation.showAskChanges && (
            <Button disabled={busy !== null} onClick={e => decide(e.currentTarget, "deny", true)}>
              {t("parts.approval.askChanges")}
            </Button>
          )}
          <Button variant="ghost" loading={busy === "deny"} disabled={busy !== null} onClick={e => decide(e.currentTarget, "deny")}>
            {presentation.noLabel}
          </Button>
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
      <p className="flex items-center gap-2 py-1 text-[0.8125rem] text-ink-3">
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
    <section aria-label={action} className="my-2 flex animate-rise flex-col gap-4 rounded-2xl border border-line-strong bg-surface p-4 shadow-float sm:flex-row sm:items-center">
      <div className="flex min-w-0 flex-1 items-start gap-3">
        <AppIcon app={part.app} />
        <div className="min-w-0">
          <h3 className="font-medium text-ink">{part.reason}</h3>
          <p className="mt-0.5 text-[0.8125rem] text-ink-3">{t("parts.connect.resumeHint")}</p>
        </div>
      </div>
      <div className="flex shrink-0 gap-2">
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
      <section aria-label={part.title} className="my-2 flex animate-rise flex-col gap-4 rounded-2xl border border-line-strong bg-surface p-4 text-left shadow-float sm:flex-row sm:items-center">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <AppIcon app={part.app ?? "composio"} />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="font-medium text-ink [overflow-wrap:anywhere]">{part.title}</h3>
              <span className="rounded-md bg-sunken px-1.5 py-0.5 font-mono text-[0.6875rem] text-ink-3">{otherApp.id}</span>
              {savedOtherApp && (
                <span className="rounded-md bg-sunken px-1.5 py-0.5 text-[0.6875rem] font-medium text-ink-2">
                  {accessLabel(savedOtherApp.access)}
                </span>
              )}
            </div>
            {part.note && <p className="mt-0.5 text-[0.8125rem] [overflow-wrap:anywhere] text-ink-3">{part.note}</p>}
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
    <section aria-label={part.title} className="my-2 flex animate-rise flex-col gap-4 rounded-2xl border border-line-strong bg-surface p-4 shadow-float sm:flex-row sm:items-center">
      <div className="flex min-w-0 flex-1 items-start gap-3">
        <AppIcon app={part.app ?? "composio"} />
        <div className="min-w-0">
          <h3 className="font-medium text-ink [overflow-wrap:anywhere]">{part.title}</h3>
          {host && <p className="mt-0.5 font-mono text-xs text-ink-2 [overflow-wrap:anywhere]">{host}</p>}
          {part.note && <p className="mt-0.5 text-[0.8125rem] [overflow-wrap:anywhere] text-ink-3">{part.note}</p>}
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

/** A recording: played right here in the chat, with the words one tap away. */
function AudioCard({ part }: { part: ArtifactPart }) {
  const t = useT();
  const open = useApp((s) => s.artifactId === part.artifactId);
  const exists = useApp((s) => s.artifacts.some((a) => a.id === part.artifactId));
  const { src, refresh } = useAudioUrl(part.artifactId, exists);
  return (
    <div className={cn("my-2 w-full max-w-md rounded-2xl border bg-surface p-3", open ? "border-accent" : "border-line-strong")}>
      <div className="flex items-center gap-3.5">
        <ArtifactIcon kind="audio" />
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium text-ink">{part.title}</span>
          <span className="block text-[0.8125rem] text-ink-3">{part.subtitle}</span>
        </span>
        {exists && (
          <button
            type="button"
            onClick={() => useApp.getState().set({ artifactId: part.artifactId })}
            className="rounded-lg px-2 py-1.5 text-sm font-medium text-ink-2 hover:bg-hover hover:text-ink"
          >
            {open ? t("common.open") : t("parts.audio.transcript")}
          </button>
        )}
      </div>
      {exists ? (
        // Loaded only when played, so a long chat does not fetch every recording.
        <audio controls preload="none" src={src} onError={refresh} className="mt-3 h-10 w-full" aria-label={t("artifact.playAudio", { title: part.title })} />
      ) : (
        <p className="mt-2.5 text-[0.8125rem] text-ink-3">{t("parts.audio.missing")}</p>
      )}
    </div>
  );
}

export function ArtifactCard({ part }: { part: ArtifactPart }) {
  const t = useT();
  const open = useApp((s) => s.artifactId === part.artifactId);
  const artifact = useApp((s) => s.artifacts.find((a) => a.id === part.artifactId));
  if (part.kind === "audio") return <AudioCard part={part} />;
  if (artifact && hasArtifactRenderer(part.kind, "Inline")) {
    return (
      <ErrorBoundary compact resetKey={artifact.id}>
        <PluginArtifactInline
          artifact={artifact}
          part={part}
          open={open}
          onExpand={() => useApp.getState().set({ artifactId: part.artifactId })}
        />
      </ErrorBoundary>
    );
  }
  return (
    <button
      type="button"
      onClick={() => useApp.getState().set({ artifactId: part.artifactId })}
      className={cn(
        "group my-2 flex w-full max-w-md items-center gap-3.5 rounded-2xl border bg-surface p-3 text-left transition-colors hover:bg-hover",
        open ? "border-accent" : "border-line-strong",
      )}
    >
      <ArtifactIcon kind={part.kind} />
      <span className="min-w-0 flex-1">
        <span className="block truncate font-medium text-ink">{part.title}</span>
        <span className="block text-[0.8125rem] text-ink-3">{part.subtitle}</span>
      </span>
      <span className="pr-1 text-sm font-medium text-ink-2 group-hover:text-ink">{open ? t("common.open") : t("common.view")}</span>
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
      <p className="flex items-center gap-2 py-1 text-[0.8125rem] text-ink-3">
        <CircleSlash className="size-3.5" aria-hidden />
        {t("parts.memory.removed")}
      </p>
    );
  }
  if (part.status === "dismissed") {
    return (
      <p className="flex items-center gap-2 py-1 text-[0.8125rem] text-ink-3">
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
      <div className="my-1.5 w-full max-w-md rounded-xl border border-line bg-surface p-3 text-[0.8125rem]">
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
    <div className="my-1.5 flex max-w-md items-start gap-2.5 rounded-xl bg-accent-soft py-2 pr-2 pl-3 text-[0.8125rem]">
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

function ErrorNavButton({ to, label }: { to: string; label: string }) {
  const inRouter = useInRouterContext();
  const className = buttonClass({ variant: "secondary", size: "sm" });
  return inRouter ? (
    <Link to={to} className={className}>
      {label}
    </Link>
  ) : (
    <a href={to} className={className}>
      {label}
    </a>
  );
}

export function ErrorNote({ message }: { message: ChatMessage }) {
  const t = useT();
  const today = useApp((s) => s.chats.find(c => c.id === message.chatId)?.todayRunId);
  const isScheduledChat = useApp((s) => Boolean(s.chats.find((c) => c.id === message.chatId)?.scheduledTaskId));
  if (!message.error) return null;
  const { title, detail, stage, hint, action, secondaryAction } = message.error;
  const manualRun = action === "run-manual" || (action === "retry" && (isScheduledChat || secondaryAction === "schedules"));
  return (
    <div role="alert" className="my-2 rounded-2xl border border-line bg-bad-soft p-4">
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
        {today ? <ErrorNavButton to="/today" label={t("nav.today")} /> : <Button
          size="sm"
          variant={manualRun ? "primary" : "secondary"}
          icon={manualRun ? <Play className="size-3.5" aria-hidden /> : undefined}
          onClick={() => void attempt(() => api.retry(message.chatId))}
        >
          {manualRun ? t("parts.error.runManually") : t("common.tryAgain")}
        </Button>}
        {!today && secondaryAction === "schedules" && <ErrorNavButton to="/schedules" label={t("parts.error.openSchedules")} />}
        {secondaryAction === "connections" && <ErrorNavButton to="/connections" label={t("parts.error.openConnections")} />}
        {secondaryAction === "folders" && <ErrorNavButton to="/settings?section=privacy" label={t("parts.error.openFolders")} />}
      </div>
    </div>
  );
}

export function ScheduleApprovalNote({ message }: { message: ChatMessage }) {
  const t = useT();
  const today = useApp((s) => s.chats.find(c => c.id === message.chatId)?.todayRunId);
  const [busy, setBusy] = useState(false);
  const approval = message.stoppedFor;
  if (!approval) return null;
  const scope = [approval.remember ? undefined : approval.app, approval.account].filter(Boolean).join(" · ");
  const isFolderApproval = approval.app === "local-files" || approval.app === "notes";
  const hasConsent = Boolean(approval.remember || approval.oneTimeReason);
  const runManually = async () => {
    setBusy(true);
    try {
      await attempt(() => api.retry(message.chatId));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section
      role="status"
      aria-label={t("schedules.status.needsApproval")}
      className="my-2 rounded-2xl border border-warn/30 bg-warn-soft p-4 text-sm [overflow-wrap:anywhere]"
    >
      <div className="flex flex-wrap items-center gap-2">
        <ShieldAlert className="size-4 shrink-0 text-warn" aria-hidden />
        <h4 className="font-semibold text-ink">{t("schedules.status.needsApproval")}</h4>
        {approval.kind && !hasConsent && (
          <span className="rounded-full bg-surface/75 px-2 py-0.5 text-xs font-medium text-ink-2">
            {approval.kind}
          </span>
        )}
      </div>
      <p className="mt-1 font-medium text-ink">{approval.title}</p>
      {hasConsent ? <ApprovalConsent approval={approval} today={Boolean(today)} />
        : approval.reason && <p className="mt-0.5 text-xs text-ink-2">{approval.reason}</p>}
      {scope && <p className="mt-0.5 text-xs text-ink-3">{scope}</p>}
      {approval.fields.length > 0 && (
        <dl className="mt-2 max-h-56 space-y-1 overflow-y-auto rounded-xl bg-surface/65 p-2.5 text-xs">
          {approval.fields.map((field, index) => (
            <div key={index}>
              <dt className="font-medium text-ink">{field.label}</dt>
              <dd className="whitespace-pre-wrap text-ink-2">{field.value}</dd>
            </div>
          ))}
        </dl>
      )}
      <p className="mt-2.5 rounded-xl bg-surface/75 px-3 py-2 text-xs leading-relaxed text-ink-2">
        {t(today ? "today.reviewHint" : hasConsent ? "parts.permission.rerun" : isFolderApproval ? "parts.scheduleApproval.folderHint" : "parts.scheduleApproval.hint")}
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {today ? <ErrorNavButton to="/today" label={t("nav.today")} /> : <Button size="sm" variant="primary" loading={busy} disabled={busy} icon={<Play className="size-3.5" aria-hidden />} onClick={() => void runManually()}>
          {t("parts.error.runManually")}
        </Button>}
        {!hasConsent && (isFolderApproval ? (
          <ErrorNavButton to="/connections?scheduledAccess=1" label={t("parts.error.openScheduledPermissions")} />
        ) : (
          <ErrorNavButton to="/connections" label={t("parts.error.openConnections")} />
        ))}
        {!today && <ErrorNavButton to="/schedules" label={t("parts.error.openSchedules")} />}
      </div>
    </section>
  );
}
