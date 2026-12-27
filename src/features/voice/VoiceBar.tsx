// Voice mode below the page. The page stays in view and in use, and a small panel opens above the bar when something needs room.
import { BarChart3, Maximize2, MessageSquareText, Mic, MicOff, Square, X } from "lucide-react";
import { Dialog } from "radix-ui";
import type { ReactNode } from "react";
import { IconButton } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { type Phase, VoiceOrb } from "./VoiceOrb";

/** A question that has to be answered before anything else on the page. The bar stays in use for the microphone. */
export function VoiceAsk({ title, children }: { title: string; children: ReactNode }) {
  return <Dialog.Root open>
    <Dialog.Portal>
      <Dialog.Overlay className="fixed inset-0 z-[55] animate-fade bg-scrim" />
      <Dialog.Content
        aria-describedby={undefined}
        // Only an answer closes it. A press beside it, or on the bar, is not one.
        onEscapeKeyDown={event => event.preventDefault()}
        onInteractOutside={event => event.preventDefault()}
        // Focus goes to the question and not to a button, so a key that was meant for the page can't answer it.
        onOpenAutoFocus={event => { event.preventDefault(); if (event.currentTarget instanceof HTMLElement) event.currentTarget.focus(); }}
        className="voice-ask dialog-card fixed z-[56] flex flex-col bg-bg py-4 shadow-overlay outline-none"
      >
        <Dialog.Title className="sr-only">{title}</Dialog.Title>
        {children}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}

export function VoiceBar({ phase, level, onOrb, orbLabel, label, model, line, muted, canMute, onMute, onStop, onVisual, reply, onFull, onEnd, panel }: {
  phase: Phase;
  level: number;
  onOrb?: () => void;
  orbLabel: string;
  label: string;
  /** The model that answers. A phone has no room for it here; the full view shows it. */
  model?: string;
  line: string;
  muted: boolean;
  canMute: boolean;
  onMute: () => void;
  /** While there is something to stop. */
  onStop?: () => void;
  onVisual?: () => void;
  /** The part of the reply that isn't read aloud. */
  reply?: { open: boolean; onToggle: () => void };
  onFull: () => void;
  onEnd: () => void;
  panel?: ReactNode;
}) {
  const t = useT();
  return (
    // A live region keeps the bar there for assistive technology while a window is open over the page.
    <section data-voice-bar aria-live="off" aria-label={t("voice.title")} className="voice-bar">
      {panel && <div className="voice-bar-panel float-plate">{panel}</div>}
      <div className="voice-bar-row">
        <VoiceOrb phase={phase} level={level} onPress={onOrb} pressLabel={orbLabel} compact />
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            <p role="status" className="min-w-0 truncate text-sm font-semibold text-ink">{label}</p>
            {model && <p className="hidden min-w-0 shrink-[4] truncate text-xs text-ink-3 sm:block">{model}</p>}
          </div>
          {line && <p className="voice-bar-line text-ink-2">{line}</p>}
        </div>
        {onVisual && <IconButton label={t("voice.visual.show")} onClick={onVisual}><BarChart3 className="size-4.5" /></IconButton>}
        {reply && <IconButton label={t("voice.fullReply")} aria-expanded={reply.open} onClick={reply.onToggle}><MessageSquareText className="size-4.5" /></IconButton>}
        {onStop
          ? <IconButton label={t("common.stop")} onClick={onStop}><Square className="size-4 fill-current" /></IconButton>
          : <IconButton label={muted ? t("voice.unmuteMic") : t("voice.muteMic")} aria-pressed={muted} disabled={!canMute} onClick={onMute}>{muted ? <MicOff className="size-4.5" /> : <Mic className="size-4.5" />}</IconButton>}
        <IconButton label={t("voice.toFull")} onClick={onFull}><Maximize2 className="size-4.5" /></IconButton>
        <IconButton label={t("voice.endVoice")} onClick={onEnd}><X className="size-5" /></IconButton>
      </div>
    </section>
  );
}
