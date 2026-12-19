import { cn, Tip } from "@/design/ui";
import { fileSize } from "@/lib/format";
import { useT } from "@/lib/i18n";
import { useReviewParts } from "@/lib/live-reviews";
import { useApp } from "@/lib/store";
import type { ActivityPart, ChatMessage, Part } from "@shared/types";
import { ThinkingPill } from "@unswitch/cards/chrome";
import { Check, Copy, Mic, Paperclip } from "lucide-react";
import { memo, useState } from "react";
import { LiveDesktopHistory } from "../voice/LiveDesktopHistory";
import { DeferredMarkdown } from "./DeferredMarkdown";
import { ActivityRow, ApprovalCard, ArtifactCard, ConnectCard, ErrorNote, LinkCard, MemoryChip, ScheduleApprovalNote } from "./Parts";

function UserMessage({ message }: { message: ChatMessage }) {
  const t = useT();
  return (
    <div className="flex flex-col items-end gap-1.5">
      {message.attachments && message.attachments.length > 0 && (
        <ul className="flex max-w-[88%] flex-wrap justify-end gap-1.5">
          {message.attachments.map((a) => (
            <li key={a.id} className="flex items-center gap-2 rounded-xl border border-line bg-surface px-2.5 py-1.5 text-[0.8125rem] text-ink-2">
              <Paperclip className="size-3.5 text-ink-3" aria-hidden />
              <span className="max-w-44 truncate">{a.name}</span>
              <span className="text-ink-3">{fileSize(a.size)}</span>
            </li>
          ))}
        </ul>
      )}
      {message.text && (
        <div className="max-w-[88%] rounded-3xl rounded-br-lg bg-sunken px-4.5 py-2.5 text-[0.90625rem] leading-relaxed whitespace-pre-wrap text-ink [overflow-wrap:anywhere] sm:max-w-[80%]">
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

/** Consecutive progress steps are shown together as one quiet block. */
function groupParts(parts: Part[]): (Part | ActivityPart[])[] {
  const out: (Part | ActivityPart[])[] = [];
  for (const part of parts) {
    const last = out[out.length - 1];
    if (part.type === "activity") {
      if (Array.isArray(last)) last.push(part);
      else out.push([part]);
    } else {
      out.push(part);
    }
  }
  return out;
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

export function AssistantMessage({ message }: { message: ChatMessage }) {
  const t = useT();
  const showTechnicalDetails = useApp((s) => s.settings.showTechnicalDetails);
  const parts = useReviewParts(message) ?? [];
  if (message.liveDesktop) return <LiveDesktopHistory message={message} />;
  const streaming = message.status === "streaming";
  const groups = groupParts(parts);
  const last = parts[parts.length - 1];
  const text = parts
    .filter((p) => p.type === "text")
    .map((p) => (p.type === "text" ? p.text : ""))
    .join("\n\n");
  const waitingOnPerson = parts.some((p) => (p.type === "approval" || p.type === "connect" || p.type === "live-review") && p.status === "pending");
  const stepInProgress = last?.type === "activity" && (last.status === "running" || last.status === "waiting");
  const showThinking = streaming && !waitingOnPerson && !stepInProgress && last?.type !== "text";

  return (
    <div className="min-w-0">
      {message.liveDelegation && (
        <div className="mb-3 rounded-xl border border-line bg-sunken/60 p-3">
          <p className="text-xs font-medium text-ink-3 [overflow-wrap:anywhere]">
            {message.model?.name && <>{message.model.name} · </>}{t("voice.liveDesktop.delegatedBy")}
          </p>
          <p className="mt-1 whitespace-pre-wrap text-sm text-ink-2 [overflow-wrap:anywhere]">{message.liveDelegation.task}</p>
        </div>
      )}
      {groups.map((group, i) => {
        if (Array.isArray(group)) {
          return (
            <div key={group[0].id} className="my-1.5">
              {group.map((p) => (
                <ActivityRow key={p.id} part={p} />
              ))}
            </div>
          );
        }
        switch (group.type) {
          case "text": {
            const activeStream = streaming && i === groups.length - 1;
            return group.text.trim() ? (
              <DeferredMarkdown
                key={group.id}
                text={group.text}
                streaming={activeStream}
                className={cn("prose-chat my-1.5", activeStream && "streaming")}
              />
            ) : null;
          }
          case "live-review":
            return <p key={group.id} className="my-2 text-sm text-ink-2 [overflow-wrap:anywhere]">
              {group.status === "pending" ? t("voice.liveDesktop.reviewOnHost")
                : group.status === "connected" ? t("connections.connected")
                : group.status === "dismissed" ? t("parts.approval.denied") : t(`parts.approval.${group.status}`)}
            </p>;
          case "approval":
            return <ApprovalCard key={group.id} part={group} chatId={message.chatId} />;
          case "connect":
            return <ConnectCard key={group.id} part={group} chatId={message.chatId} />;
          case "artifact":
            return <ArtifactCard key={group.id} part={group} />;
          case "memory":
            return <MemoryChip key={group.id} part={group} />;
          case "link":
            return <LinkCard key={group.id} part={group} />;
          default:
            return null;
        }
      })}

      {showThinking && (
        <div className="uc-root my-2">
          <ThinkingPill label={t("nav.working")} />
        </div>
      )}

      {message.status === "error" && <ErrorNote message={message} />}
      {message.stoppedFor && <ScheduleApprovalNote message={message} />}
      {message.status === "stopped" && !message.stoppedFor && <p className="py-1 text-[0.8125rem] text-ink-3">{t("chat.stoppedNote")}</p>}
      {!streaming && message.status === "done" && message.truncated && <p className="py-1 text-[0.8125rem] text-ink-3">{t("chat.truncatedNote")}</p>}

      {!streaming && text.trim() && (
        <div className="mt-1 -ml-2 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-ink-3">
          <div className="flex items-center gap-1">
            <CopyButton text={text} />
            {message.model && <span>{message.model.name}</span>}
          </div>
          {showTechnicalDetails && message.usage && message.usage.totalTokens > 0 && (
            <span className="tabular-nums text-[0.6875rem] text-ink-3">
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

export const MessageView = memo(function MessageView({ message }: { message: ChatMessage }) {
  const t = useT();
  return <article aria-label={message.role === "user" ? t("chat.you") : t("chat.assistant")}>{message.role === "user" ? <UserMessage message={message} /> : <AssistantMessage message={message} />}</article>;
});
