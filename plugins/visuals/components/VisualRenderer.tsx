import { ArtifactIcon } from "@/design/icons";
import { cn } from "@/design/ui";
import { useLocale, useT } from "@/lib/i18n";
import type { ArtifactInlineProps, ArtifactPanelProps, ArtifactVoiceProps } from "@/lib/pluginUi";
import { safeExternalUrl } from "@/lib/safeUrl";
import { useApp } from "@/lib/store";
import { JSONUIProvider, Renderer } from "@json-render/react";
import type { Artifact, VisualSpec } from "@shared/types";
import { AgentCardsProvider, type CardIntent, type CardSurface } from "@unswitch/cards";
import { Maximize2 } from "lucide-react";
import { useCallback, useMemo } from "react";
import { resolveRenderSpec } from "../validate";
import { VisualExportMenu } from "./exportActions";
import { hueSwatch } from "./palette";
import { VisualRenderContext, visualRegistry } from "./registry";

function formatDraftReply(intent: Extract<CardIntent, { kind: "submit_draft" }>): string {
  const headerLines = [
    `Please prepare and send this ${intent.draftKind} draft (show approval before sending):`,
    intent.payload.to?.length ? `To: ${intent.payload.to.join(", ")}` : "",
    intent.payload.subject ? `Subject: ${intent.payload.subject}` : "",
    intent.payload.attachments?.length ? `Attachments: ${intent.payload.attachments.join(", ")}` : "",
  ].filter(Boolean);
  return `${headerLines.join("\n")}\n\n${intent.payload.body}`;
}

function VisualCanvas({
  artifact: { id, chatId },
  spec,
  surface,
  framelessSingle = false,
  className,
}: {
  artifact: Pick<Artifact, "id" | "chatId">;
  spec: VisualSpec;
  surface: CardSurface;
  framelessSingle?: boolean;
  className?: string;
}) {
  const t = useT();
  const locale = useLocale();
  const ui = useMemo(() => resolveRenderSpec(spec), [spec]);

  const handleIntent = useCallback(
    (intent: CardIntent) => {
      const app = useApp.getState();
      if (intent.kind === "copy") {
        if (typeof navigator !== "undefined" && navigator.clipboard) {
          void navigator.clipboard
            .writeText(intent.content)
            .then(() => app.toast(t("common.copied"), "ok"))
            .catch(() => app.toast(t("chat.copyBlocked"), "bad"));
        }
        return;
      }
      if (intent.kind === "open_url") {
        const safe = safeExternalUrl(intent.url);
        if (safe && typeof window !== "undefined") {
          window.open(safe, "_blank", "noopener,noreferrer");
        }
        return;
      }
      if (intent.kind === "reply" || intent.kind === "submit_draft") {
        const text = intent.kind === "reply" ? intent.text : formatDraftReply(intent);
        if (!chatId) {
          app.toast(t("common.copied"), "neutral");
          return;
        }
        // Always routes through a normal user chat turn so any real external write still passes Unswitch's signed ApprovalCard gate.
        // In a Canvas dock the chart can come from another chat, and then the runtime treats its words as read there.
        void app.send(chatId, text, { card: id });
      }
    },
    [chatId, id, t],
  );

  const cardStrings = useMemo(
    () => ({
      copy: t("common.copy"),
      copied: t("common.copied"),
    }),
    [t],
  );

  if (!ui) return null;
  const elementCount = Object.keys(ui.elements ?? {}).length;

  return (
    <div className={cn("@container min-w-0", className)}>
      <AgentCardsProvider surface={surface} locale={locale} strings={cardStrings} onIntent={handleIntent}>
        <VisualRenderContext.Provider
          value={{
            theme: spec.theme,
            printMode: false,
            framelessSingleCard: framelessSingle && elementCount === 1,
          }}
        >
          <JSONUIProvider registry={visualRegistry}>
            <Renderer spec={ui} registry={visualRegistry} />
          </JSONUIProvider>
        </VisualRenderContext.Provider>
      </AgentCardsProvider>
    </div>
  );
}

export function VisualInline({ artifact, open, action, onExpand }: ArtifactInlineProps) {
  const t = useT();
  const spec = artifact.visual;
  if (!spec) return null;
  const accent = hueSwatch(spec.theme ?? "blue");

  return (
    <section
      aria-label={spec.title}
      className={cn(
        "@container my-3 w-full animate-rise overflow-hidden rounded-2xl border bg-surface shadow-soft transition-colors",
        open ? "border-accent" : "border-line-strong",
      )}
    >
      <div className="h-1 w-full" style={{ background: accent.solid }} aria-hidden />
      <header className="flex items-center gap-2.5 border-b border-line px-3.5 py-3 sm:px-4">
        <ArtifactIcon kind="visual" size="sm" />
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-[0.9375rem] font-semibold text-ink">{spec.title}</h3>
          {spec.subtitle && <p className="truncate text-xs text-ink-3">{spec.subtitle}</p>}
        </div>
        <VisualExportMenu spec={spec} compact />
        <button
          type="button"
          onClick={onExpand}
          className="inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-xl border border-line bg-surface px-2.5 text-xs font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink"
          aria-label={action ?? t("visual.expand")}
        >
          <Maximize2 className="size-3.5" aria-hidden />
          <span>{action ?? (open ? t("common.open") : t("visual.expand"))}</span>
        </button>
      </header>
      <div className="p-3.5 sm:p-4">
        <VisualCanvas artifact={artifact} spec={spec} surface="inline" framelessSingle />
      </div>
    </section>
  );
}

export function VisualPanel({ artifact }: ArtifactPanelProps) {
  const spec = artifact.visual;
  if (!spec) return null;
  const accent = hueSwatch(spec.theme ?? "blue");

  return (
    <div className="relative h-full overflow-y-auto">
      <div className="mx-auto max-w-[46rem] space-y-5 px-4 py-5 sm:px-7 sm:py-7">
        {(spec.subtitle || spec.spokenSummary) && (
          <div className="rounded-2xl border p-3.5" style={{ background: accent.soft, borderColor: accent.border }}>
            {spec.subtitle && (
              <p className="text-xs font-semibold uppercase tracking-wide" style={{ color: accent.text }}>
                {spec.subtitle}
              </p>
            )}
            {spec.spokenSummary && <p className={cn("text-sm leading-relaxed text-ink", spec.subtitle && "mt-1")}>{spec.spokenSummary}</p>}
          </div>
        )}
        <VisualCanvas artifact={artifact} spec={spec} surface="panel" />
      </div>
    </div>
  );
}

export function VisualHeaderActions({ artifact }: ArtifactPanelProps) {
  if (!artifact.visual) return null;
  return <VisualExportMenu spec={artifact.visual} />;
}

export function VisualVoice({ artifact, expanded }: ArtifactVoiceProps) {
  const spec = artifact.visual;
  if (!spec) return null;

  return (
    <div className={cn("min-w-0", expanded ? "mx-auto max-w-[48rem] px-4 py-5 sm:px-7 sm:py-6" : "p-3.5 sm:p-4")}>
      {spec.subtitle && <p className="mb-3 text-xs font-medium text-ink-3">{spec.subtitle}</p>}
      <VisualCanvas artifact={artifact} spec={spec} surface="voice" framelessSingle />
    </div>
  );
}
