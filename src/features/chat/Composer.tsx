import { toAttachment } from "@/lib/attachments";
import { cn, IconButton, Tip } from "@/design/ui";
import { fileSize } from "@/lib/format";
import { useT } from "@/lib/i18n";
import { PluginComposerActions, PluginComposerBanners } from "@/lib/pluginUi";
import { useApp } from "@/lib/store";
import type { Attachment } from "@shared/types";
import { ArrowUp, AudioLines, Paperclip, Square, X } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

export function Composer({
  draftKey,
  placeholder,
  running,
  onSend,
  onStop,
  onVoice,
  modelSlot,
  autoFocus,
  elevated,
}: {
  draftKey: string;
  placeholder?: string;
  running?: boolean;
  onSend: (text: string, attachments: Attachment[]) => Promise<boolean> | boolean;
  onStop?: () => void;
  onVoice?: () => void;
  modelSlot?: ReactNode;
  autoFocus?: boolean;
  elevated?: boolean;
}) {
  const t = useT();
  const draft = useApp((s) => s.drafts[draftKey] ?? "");
  const setDraft = useApp((s) => s.setDraft);
  const plugins = useApp((s) => s.plugins);
  const enabledPluginIds = new Set(plugins.filter((p) => p.state === "ready").map((p) => p.id));
  const [files, setFiles] = useState<Attachment[]>([]);
  const [dragging, setDragging] = useState(false);
  const [sending, setSending] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  // Grow with the text, up to a comfortable limit.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, [draft]);

  useEffect(() => {
    setFiles([]);
    if (autoFocus && !window.matchMedia("(pointer: coarse)").matches) ref.current?.focus();
  }, [draftKey, autoFocus]);

  const addFiles = useCallback(async (list: FileList | File[] | null) => {
    if (!list) return;
    const next = await Promise.all(Array.from(list).slice(0, 8).map(toAttachment));
    setFiles((current) => [...current, ...next].slice(0, 8));
  }, []);

  const canSend = (draft.trim().length > 0 || files.length > 0) && !sending;

  const submit = async () => {
    if (!canSend) return;
    const text = draft.trim();
    const attached = files;
    setSending(true);
    const restoreDraft = useApp.getState().takeDraft(draftKey);
    setFiles([]);
    const ok = await onSend(text, attached);
    setSending(false);
    if (!ok) {
      // Nothing was sent: give the person their words back.
      restoreDraft();
      setFiles(attached);
    }
    ref.current?.focus();
  };

  return (
    <div>
      <PluginComposerBanners draftKey={draftKey} onSend={onSend} enabledPluginIds={enabledPluginIds} />
      <div
        className={cn(
          "composer-shell relative rounded-[1.75rem] bg-surface",
          elevated && "composer-shell-elevated",
          dragging && "!border-accent ring-[3px] ring-accent/15",
        )}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("Files")) {
          e.preventDefault();
          setDragging(true);
        }
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        void addFiles(e.dataTransfer.files);
      }}
    >
      {files.length > 0 && (
        <ul className="flex flex-wrap gap-1.5 px-3.5 pt-3.5" aria-label={t("chat.attachedFiles")}>
          {files.map((f) => (
            <li key={f.id} className="flex items-center gap-2 rounded-xl bg-sunken py-1 pr-1 pl-2.5 text-[0.8125rem] text-ink-2">
              <Paperclip className="size-3.5 text-ink-3" aria-hidden />
              <span className="max-w-40 truncate">{f.name}</span>
              <span className="text-ink-3">{fileSize(f.size)}</span>
              <button
                type="button"
                aria-label={t("chat.removeFile", { name: f.name })}
                onClick={() => setFiles((c) => c.filter((x) => x.id !== f.id))}
                className="grid size-6 place-items-center rounded-md text-ink-3 hover:bg-hover hover:text-ink"
              >
                <X className="size-3.5" />
              </button>
            </li>
          ))}
        </ul>
      )}

      <label htmlFor="composer-input" className="sr-only">
        {t("chat.composerLabel")}
      </label>
      <textarea
        id="composer-input"
        ref={ref}
        rows={1}
        value={draft}
        placeholder={running ? t("chat.placeholderRunning") : (placeholder ?? t("chat.placeholderNew"))}
        onChange={(e) => setDraft(draftKey, e.target.value)}
        onPaste={(e) => {
          if (e.clipboardData.files.length) {
            e.preventDefault();
            void addFiles(e.clipboardData.files);
          }
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && !window.matchMedia("(pointer: coarse)").matches) {
            e.preventDefault();
            void submit();
          } else if (e.key === "Escape" && running) {
            e.preventDefault();
            onStop?.();
          }
        }}
        className="block max-h-[min(14rem,30dvh)] w-full resize-none bg-transparent px-5 pt-4 pb-1 text-base leading-relaxed text-ink outline-none placeholder:text-ink-3 sm:text-[0.9375rem]"
      />

      <div className="flex items-center gap-1 px-2.5 pt-1 pb-2.5">
        <input ref={fileRef} type="file" multiple hidden onChange={(e) => (void addFiles(e.target.files), (e.target.value = ""))} />
        <IconButton className="pointer-coarse:size-[44px]!" label={t("chat.attachFiles")} onClick={() => fileRef.current?.click()}>
          <Paperclip className="size-4.5" />
        </IconButton>
        <div className="min-w-0 flex-1">{modelSlot}</div>
        <PluginComposerActions draftKey={draftKey} onSend={onSend} enabledPluginIds={enabledPluginIds} />
        {onVoice && (
          <IconButton className="pointer-coarse:size-[44px]!" label={t("chat.talkInstead")} onClick={onVoice}>
            <AudioLines className="size-4.5" />
          </IconButton>
        )}
        {running && (
          <Tip label={t("chat.stopEsc")}>
            <button
              type="button"
              aria-label={t("common.stop")}
              onClick={onStop}
              className={cn("grid size-9 shrink-0 pointer-coarse:size-[44px] place-items-center rounded-full transition-colors", canSend ? "border border-line-strong text-ink hover:bg-hover" : "bg-ink text-surface hover:opacity-90")}
            >
              <Square className="size-3.5 fill-current" />
            </button>
          </Tip>
        )}
        {(!running || canSend) && (
          <Tip label={running ? t("chat.sendNow") : t("chat.send")}>
            <button
              type="button"
              aria-label={t("chat.sendMessage")}
              disabled={!canSend}
              onClick={() => void submit()}
              className={cn(
                "grid size-9 shrink-0 pointer-coarse:size-[44px] place-items-center rounded-full transition-colors",
                canSend
                  ? "btn-primary"
                  : "bg-sunken text-ink-3 shadow-none",
              )}
            >
              <ArrowUp className="size-4.5" strokeWidth={2.4} />
            </button>
          </Tip>
        )}
      </div>

      {dragging && (
        <div className="pointer-events-none absolute inset-0 grid place-items-center rounded-[1.75rem] bg-accent-soft/90 text-sm font-medium text-accent" aria-hidden>
          {t("chat.dropFiles")}
        </div>
      )}
      </div>
    </div>
  );
}
