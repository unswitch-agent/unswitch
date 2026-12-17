import { useLocale, useT } from "@/lib/i18n";
import { useLiveTranscript } from "@/lib/live-transcripts";
import type { ChatMessage, LiveDesktopActivity } from "@shared/types";
import { ChevronDown, Radio } from "lucide-react";

/** Never interpret a dispatched click as proof the intended page loaded. */
export function LiveActivityLine({ step }: { step: LiveDesktopActivity }) {
  const t = useT();
  return (
    <span className={step.issue ? "text-bad" : "text-ink-2"}>
      <span className="font-medium">{t(`voice.liveDesktop.action.${step.action}`)}</span>
      {" · "}
      {step.issue
        ? t(`voice.liveDesktop.issue.${step.issue}`)
        : t(step.action === "tab" ? "voice.liveDesktop.tabSent" : "voice.liveDesktop.stepDone")}
    </span>
  );
}

/** Only the current tab can supply the separate, in-memory transcript. */
export function LiveDesktopHistory({ message }: { message: ChatMessage }) {
  const t = useT();
  const locale = useLocale();
  const transcript = useLiveTranscript(message.chatId, message.id);
  const history = message.liveDesktop;
  if (!history) return null;
  const last = history.steps.at(-1);
  const time = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  return (
    <details className="group rounded-2xl border border-line bg-sunken/40 text-sm [overflow-wrap:anywhere]">
      <summary className="cursor-pointer list-none rounded-2xl p-3 [&::-webkit-details-marker]:hidden">
        <span className="flex items-center gap-2 font-medium text-ink">
          <Radio aria-hidden className="size-4 shrink-0 text-ink-3" />
          <span className="min-w-0 flex-1">{t("voice.liveDesktop.activity")}</span>
          <span className="text-xs font-normal tabular-nums text-ink-3">{time.format(message.createdAt)}</span>
          <ChevronDown aria-hidden className="size-4 shrink-0 text-ink-3 group-open:rotate-180" />
        </span>
        <span className="mt-1.5 block text-xs leading-relaxed text-ink-2">
          {last ? <LiveActivityLine step={last} /> : t("voice.liveDesktop.noSteps")}
        </span>
      </summary>
      <div className="space-y-4 border-t border-line p-3">
        {last && (
          <div>
            {history.omitted > 0 && (
              <p className="mb-2 text-xs text-ink-3">{t("voice.liveDesktop.earlierSteps", { number: history.omitted })}</p>
            )}
            <ol className="max-h-60 space-y-2 overflow-y-auto text-xs leading-relaxed" tabIndex={0}>
              {history.steps.map((step, index) => (
                <li key={index} className="flex items-baseline gap-2">
                  <span className="shrink-0 tabular-nums text-ink-3">{time.format(step.at)}</span>
                  <LiveActivityLine step={step} />
                </li>
              ))}
            </ol>
          </div>
        )}
        <div className="space-y-1.5">
          <p className="font-medium text-ink">{t("voice.liveDesktop.transcript")}</p>
          <p className="text-xs text-ink-3">
            {t(transcript ? "voice.liveDesktop.transcriptNote" : "voice.liveDesktop.noTranscript")}
          </p>
          {transcript?.shortened && <p className="text-xs text-ink-3">{t("voice.liveDesktop.shortened")}</p>}
          {transcript && (
            <ol className="max-h-80 space-y-3 overflow-y-auto" tabIndex={0}>
              {transcript.lines.map((line, index) => (
                <li key={index}>
                  <p className="text-xs font-medium text-ink-3">{line.role === "user" ? t("chat.you") : t("voice.liveDesktop.providerModel")}</p>
                  <p dir="auto" className="mt-0.5 whitespace-pre-wrap text-ink">{line.text}</p>
                </li>
              ))}
            </ol>
          )}
        </div>
      </div>
    </details>
  );
}
