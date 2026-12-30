import { cn, Tip } from "@/design/ui";
import { fileSize } from "@/lib/format";
import { useT } from "@/lib/i18n";
import { useReviewParts } from "@/lib/live-reviews";
import { useApp } from "@/lib/store";
import type { ChatMessage } from "@shared/types";
import { validNotePath } from "@shared/today-source";
import { ThinkingPill } from "@unswitch/cards/chrome";
import { Check, Copy, Link2, Mic, Paperclip, Wand } from "lucide-react";
import { Fragment, memo, useState } from "react";
import { openedDocks } from "@/features/canvas/opened-dock";
import { OpenDockLinks } from "@/features/canvas/OpenDockLinks";
import { NoteChip } from "@/features/notes/NoteChip";
import { ReviewSkillLink, SaveAsSkill } from "@/features/skills/SaveAsSkill";
import { KeepOnStart, OpenTileLinks } from "@/features/tiles/KeepOnStart";
import { LiveDesktopHistory } from "../voice/LiveDesktopHistory";
import { mainChatText, partitionMessageParts } from "./activityModel";
import type { DispatchPermission } from "../../../shared/dispatch-permissions.ts";
import { PendingPermission } from "./DispatchPermissions";
import { CompletedActivityPill, WorkingTrigger } from "./AgentActivityTrigger";
import { DeferredMarkdown } from "./DeferredMarkdown";
import { ApprovalCard, ArtifactCard, ConnectCard, ErrorNote, LinkCard, MemoryChip, ScheduleApprovalNote } from "./Parts";
import { UnsentCard } from "./UnsentCard";

function UserMessage({ message }: { message: ChatMessage }) {
  const t = useT();
  return (
    <div className="flex flex-col items-end gap-1.5">
      {message.attachments && message.attachments.length > 0 && (
        <ul className="-m-2 flex max-h-60 max-w-[88%] flex-wrap justify-end gap-1.5 overflow-y-auto p-2">
          {message.attachments.map((a) => (
            <li key={a.id} className="flex items-center gap-2 rounded-md bg-surface px-2.5 py-1.5 text-[0.875rem] text-ink-2">
              <Paperclip className="size-3.5 text-ink-3" aria-hidden />
              <span className="max-w-44 truncate">{a.name}</span>
              <span className="text-ink-3">{fileSize(a.size)}</span>
            </li>
          ))}
        </ul>
      )}
      {message.about && <p className="flex max-w-[88%] items-center gap-2 text-[0.875rem] text-ink-2"><Link2 className="size-3.5 shrink-0" aria-hidden /><bdi className="truncate">{message.about.label}</bdi></p>}
      {(message.text || message.skill) && (
        <div className="max-w-[88%] rounded-md bg-tile-accent px-4 py-3 text-[1.0625rem] leading-normal whitespace-pre-wrap text-white [overflow-wrap:anywhere] sm:max-w-[80%]">
          {message.skill && <span className="flex items-center gap-2 font-semibold"><Wand className="size-4 shrink-0" aria-hidden /><bdi className="min-w-0">{message.skill.name}</bdi></span>}
          {message.text}
        </div>
      )}
      {message.viaVoice && (
        <p className="flex items-center gap-1 pr-1 text-xs text-ink-3">
          <Mic className="size-3" aria-hidden /> {t("chat.spoken")}
        </p>
      )}
    </div>
  );
}

function CopyButton({ text }: { text: string }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  return (
    <Tip label={copied ? t("common.copied") : t("common.copy")}>
      <button
        type="button"
        aria-label={t("chat.copyAnswer")}
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(text);
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1500);
          } catch {
            useApp.getState().toast(t("chat.copyBlocked"), "bad");
          }
        }}
        className="grid size-8 place-items-center rounded-lg text-ink-3 transition-colors hover:bg-hover hover:text-ink"
      >
        {copied ? <Check className="size-4 text-ok" /> : <Copy className="size-4" />}
      </button>
    </Tip>
  );
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(tokens);
}

export function AssistantMessage({ message, inVoice = false, permission }: { message: ChatMessage; inVoice?: boolean; permission?: DispatchPermission | null }) {
  const t = useT();
  const showTechnicalDetails = useApp((s) => s.settings.showTechnicalDetails);
  const parts = useReviewParts(message) ?? [];
  if (message.liveDesktop) return <LiveDesktopHistory message={message} />;
  const streaming = message.status === "streaming";
  const partition = partitionMessageParts({ ...message, parts });
  const chatParts = partition.chatParts;
  const lastChatPart = chatParts[chatParts.length - 1];
  const text = mainChatText(chatParts);
  const waitingOnPerson = !!permission || chatParts.some((p) => (p.type === "approval" || p.type === "connect" || p.type === "live-review") && p.status === "pending");
  const showWorking = streaming && !waitingOnPerson && (partition.activeStep !== null || lastChatPart?.type !== "text");
  const showCompletedFooter = !streaming && (text.trim().length > 0 || (!inVoice && partition.hasActivity));
  const referencedNotes = [...new Set(
    parts.flatMap((p) =>
      p.type === "activity" && p.status === "done" && (p.tool === "notes_read" || p.tool === "notes_write")
        ? (p.notePaths ?? []).filter(validNotePath)
        : [],
    ),
  )];

  return (
    <div className="min-w-0">
      {message.liveDelegation && (
        <div className="mb-3 rounded-xl bg-sunken p-3">
          <p className="text-xs font-medium text-ink-3 [overflow-wrap:anywhere]">
            {message.model?.name && <>{message.model.name} · </>}{t("voice.liveDesktop.delegatedBy")}
          </p>
          <p className="mt-1 whitespace-pre-wrap text-sm text-ink-2 [overflow-wrap:anywhere]">{message.liveDelegation.task}</p>
        </div>
      )}
      {chatParts.map((part, i) => {
        switch (part.type) {
          case "text": {
            const activeStream = streaming && i === chatParts.length - 1;
            return part.text.trim() ? (
              <DeferredMarkdown
                key={part.id}
                text={part.text}
                streaming={activeStream}
                className="prose-chat my-1.5"
              />
            ) : null;
          }
          case "live-review":
            return <p key={part.id} className="my-2 text-sm text-ink-2 [overflow-wrap:anywhere]">
              {part.status === "pending" ? t("voice.liveDesktop.reviewOnHost")
                : part.status === "connected" ? t("connections.connected")
                : part.status === "dismissed" ? t("parts.approval.denied") : t(`parts.approval.${part.status}`)}
            </p>;
          case "approval":
            return <ApprovalCard key={part.id} part={part} chatId={message.chatId} />;
          case "connect":
            return <ConnectCard key={part.id} part={part} chatId={message.chatId} />;
          case "artifact":
            return (
              <Fragment key={part.id}>
                <ArtifactCard part={part} />
                {!inVoice && !streaming && !part.panel && <KeepOnStart message={message} artifactId={part.artifactId} />}
              </Fragment>
            );
          case "memory":
            return <MemoryChip key={part.id} part={part} />;
          case "link":
            return <LinkCard key={part.id} part={part} />;
          case "unsent":
            return <UnsentCard key={part.id} part={part} chatId={message.chatId} messageId={message.id} />;
          default:
            return null;
        }
      })}

      {permission && <PendingPermission chatId={permission.chatId} />}
      {showWorking && (
        inVoice ? (
          <div className="uc-root my-2">
            <ThinkingPill label={t("nav.working")} />
          </div>
        ) : (
          <WorkingTrigger chatId={message.chatId} messageId={message.id} partition={partition} />
        )
      )}

      {message.status === "error" && <ErrorNote message={message} />}
      {message.stoppedFor && <ScheduleApprovalNote message={message} />}
      {message.status === "stopped" && !message.stoppedFor && <p className="py-1 text-[0.875rem] text-ink-3">{t("chat.stoppedNote")}</p>}
      {!streaming && message.status === "done" && message.truncated && <p className="py-1 text-[0.875rem] text-ink-3">{t("chat.truncatedNote")}</p>}

      {!inVoice && !streaming && referencedNotes.length > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {referencedNotes.map((notePath) => (
            <NoteChip key={notePath} path={notePath} />
          ))}
        </div>
      )}

      {!inVoice && !streaming && <OpenTileLinks message={message} />}
      {!inVoice && !streaming && <OpenDockLinks ids={openedDocks(message)} />}
      {!streaming && <ReviewSkillLink message={message} />}

      {showCompletedFooter && (
        <div className={cn("mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-ink-3", text.trim() && "-ml-2")}>
          {text.trim() && (
            <div className="flex min-w-0 flex-wrap items-center gap-1">
              <CopyButton text={text} />
              {!inVoice && message.status === "done" && <KeepOnStart message={message} />}
              {!inVoice && message.status === "done" && <SaveAsSkill message={message} />}
              {message.model && <span className="min-w-0 truncate pl-2">{message.model.name}</span>}
            </div>
          )}
          {!inVoice && partition.hasActivity && (
            <CompletedActivityPill chatId={message.chatId} messageId={message.id} partition={partition} />
          )}
          {showTechnicalDetails && text.trim() && message.usage && message.usage.totalTokens > 0 && (
            <span className="tabular-nums text-[0.75rem] text-ink-3">
              {(() => {
                const denom = message.usage.input + message.usage.cacheRead + message.usage.cacheWrite;
                const cachePct = denom > 0 && message.usage.cacheRead > 0 ? Math.round((message.usage.cacheRead / denom) * 100) : 0;
                const costStr =
                  typeof message.usage.cost === "number" && message.usage.cost >= 0.0005
                    ? ` · $${message.usage.cost < 0.01 ? message.usage.cost.toFixed(4) : message.usage.cost.toFixed(3)}`
                    : "";
                return (
                  <>
                    {t("chat.usageTokens", { tokens: formatCompactTokens(message.usage.totalTokens) })}
                    {cachePct > 0 ? ` · ${t("chat.usageCached", { pct: String(cachePct) })}` : ""}
                    {costStr}
                  </>
                );
              })()}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

export const MessageView = memo(function MessageView({ message, permission }: { message: ChatMessage; permission?: DispatchPermission | null }) {
  const t = useT();
  return <article aria-label={message.role === "user" ? t("chat.you") : t("chat.assistant")}>{message.role === "user" ? <UserMessage message={message} /> : <AssistantMessage message={message} permission={permission} />}</article>;
});
