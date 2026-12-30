import { toAttachment } from "@/lib/attachments";
import { MAX_ATTACHMENTS } from "@shared/connector-files";
import { useHandedOver } from "@/features/files/handedOver";
import { lazyImport, OverlayErrorBoundary } from "@/design/ErrorBoundary";
import { Logo } from "@/design/icons";
import { cn, Tip } from "@/design/ui";
import { fileSize } from "@/lib/format";
import { useT } from "@/lib/i18n";
import { PluginComposerActions, PluginComposerBanners } from "@/lib/pluginUi";
import { useApp } from "@/lib/store";
import type { SkillKeys } from "@/features/skills/SkillMenu";
import { type ShownSkill, type SkillStart, skillsToStart } from "@shared/saved-skills";
import type { Attachment } from "@shared/types";
import { ArrowUp, AudioLines, Link2, Paperclip, Plus, Square, Wand, X } from "lucide-react";
import { type ReactNode, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

const SkillMenu = lazyImport(() => import("@/features/skills/SkillMenu"), m => m.SkillMenu);

/** Taller than one line of text at any text size, and shorter than two. */
const ONE_LINE = 62;
/** What follows a slash that begins the message and is all there is so far. */
const slashWords = (draft: string) => /^\/([^/\n]{0,80})$/.exec(draft)?.[1];

export function Composer({
  id = "composer-input",
  draftKey,
  placeholder,
  running,
  onSend,
  onStop,
  onVoice,
  modelSlot,
  autoFocus,
  about,
}: {
  /** Only for a second message box on the same screen. */
  id?: string;
  draftKey: string;
  placeholder?: string;
  running?: boolean;
  onSend: (text: string, attachments: Attachment[], skill?: SkillStart) => Promise<boolean> | boolean;
  onStop?: () => void;
  onVoice?: () => void;
  modelSlot?: ReactNode;
  autoFocus?: boolean;
  /** What the page shows, which goes along with the message. */
  /** `whole` is the page as it is, and not something the person picked on it. */
  about?: { label: string; on: boolean; whole?: boolean; onToggle: () => void };
}) {
  const t = useT();
  const draft = useApp((s) => s.drafts[draftKey] ?? "");
  const setDraft = useApp((s) => s.setDraft);
  // Voice mode as a bar leaves this page in view, and there is one spoken conversation at a time.
  const talking = useApp((s) => s.voiceFor !== null);
  const plugins = useApp((s) => s.plugins);
  const enabledPluginIds = new Set(plugins.filter((p) => p.state === "ready").map((p) => p.id));
  const [files, setFiles] = useState<Attachment[]>([]);
  // What is attached by now, for files that arrive while others are still being read.
  const filesNow = useRef(files);
  filesNow.current = files;
  const skills = useApp((s) => s.savedSkills);
  const [skillId, setSkillId] = useState<string>();
  // Always the skill as the person last approved it. One that is turned off meanwhile leaves the message box.
  const skill = skills.find((s) => s.id === skillId && s.state === "on");
  // `start`: someone chose "Run a skill" for files in the file manager, so the one they pick starts at once.
  const [picking, setPicking] = useState<boolean | "start">(false);
  const [notNow, setNotNow] = useState(false);
  const typed = notNow ? undefined : slashWords(draft);
  const shell = useRef<HTMLDivElement>(null);
  const skillsButton = useRef<HTMLButtonElement>(null);
  const skillKeys = useRef<SkillKeys>(null);
  const [dragging, setDragging] = useState(false);
  const [sending, setSending] = useState(false);
  const [tall, setTall] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  // Grow with the text, up to a comfortable limit. The second line gives the text a row of its own, which it keeps until the box is empty.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    const height = el.scrollHeight;
    el.style.height = `${Math.min(height, 220)}px`;
    setTall((was) => Boolean(draft) && (was || height > ONE_LINE));
  }, [draft, tall]);

  useEffect(() => {
    setFiles([]);
    setSkillId(undefined);
    setPicking(false);
    if (autoFocus && !window.matchMedia("(pointer: coarse)").matches) ref.current?.focus();
  }, [draftKey, autoFocus]);

  const attach = useCallback((next: Attachment[]) => {
    const all = [...filesNow.current, ...next], left = all.slice(MAX_ATTACHMENTS);
    filesNow.current = all.slice(0, MAX_ATTACHMENTS);
    setFiles(filesNow.current);
    if (left.length) useApp.getState().toast(t("chat.filesLeft", { count: MAX_ATTACHMENTS, names: left.map(({ name }) => name).join(", ") }), "bad");
  }, [t]);
  const addFiles = async (list: FileList | File[] | null) => {
    if (list) attach(await Promise.all(Array.from(list).map(toAttachment)));
  };
  useHandedOver(draftKey, attach, setPicking);

  const closeSkills = () => {
    if (picking) setPicking(false);
    else setNotNow(true);
  };
  const pickSkill = (picked: ShownSkill) => {
    if (picking === "start") {
      setPicking(false);
      return void submit(picked);
    }
    setSkillId(picked.id);
    if (!picking) setDraft(draftKey, "");
    else if (window.matchMedia("(pointer: coarse)").matches) return setPicking(false);
    setPicking(false);
    ref.current?.focus();
  };

  const canSend = (draft.trim().length > 0 || files.length > 0 || Boolean(skill)) && !sending;

  const submit = async (started = skill) => {
    if (!canSend) return;
    const text = draft.trim();
    const attached = files;
    setSending(true);
    const restoreDraft = useApp.getState().takeDraft(draftKey);
    setFiles([]);
    setSkillId(undefined);
    const ok = await onSend(text, attached, started && { id: started.id, version: started.version });
    setSending(false);
    if (!ok) {
      // Nothing was sent: give the person their words back.
      restoreDraft();
      setFiles(attached);
      setSkillId(started?.id);
    }
    ref.current?.focus();
  };

  return (
    <div data-composer="" className="composer">
      <PluginComposerBanners draftKey={draftKey} onSend={onSend} enabledPluginIds={enabledPluginIds} />
      <div
        ref={shell}
        className="composer-shell"
        data-tall={tall || undefined}
        data-filled={Boolean(draft) || files.length > 0 || Boolean(skill) || undefined}
        data-dragging={dragging || undefined}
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
        <ul className="flex max-h-[min(10.5rem,28dvh)] flex-wrap gap-1.5 overflow-y-auto px-3.5 pt-3.5" aria-label={t("chat.attachedFiles")}>
          {files.map((f) => (
            <li key={f.id} className="flex items-center gap-2 rounded-md bg-sunken py-1 pr-1 pl-2.5 text-[0.875rem] text-ink-2">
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

      {skill && (
        <button type="button" aria-label={t("chat.withoutSkill", { name: skill.name })} className="composer-about" onMouseDown={e => e.preventDefault()} onClick={() => setSkillId(undefined)}>
          <Wand className="size-4 shrink-0" aria-hidden /><bdi className="truncate">{skill.name}</bdi><X className="size-3.5 shrink-0" aria-hidden />
        </button>
      )}
      {about && (
        <button type="button" role="switch" aria-checked={about.on} aria-label={t("chat.about", { what: about.label })} className="composer-about" data-whole={about.whole || undefined} onMouseDown={e => e.preventDefault()} onClick={about.onToggle}>
          {about.on ? <Link2 className="size-4 shrink-0" aria-hidden /> : <Plus className="size-4 shrink-0" aria-hidden />}<bdi className="truncate">{about.label}</bdi>{about.on && <X className="size-3.5 shrink-0" aria-hidden />}
        </button>
      )}
      <div
        className="composer-row"
        // A press on a button leaves the focus where it is. On a narrow page the box grows with it, and the button would move away under the pointer.
        onMouseDown={(e) => { if (e.target instanceof Element && e.currentTarget.contains(e.target) && e.target.closest("button")) e.preventDefault(); }}
        onClick={(e) => e.target === e.currentTarget && ref.current?.focus()}
      >
        <Logo className="composer-mark" />
        <label htmlFor={id} className="sr-only">
          {t("chat.composerLabel")}
        </label>
        <textarea
          id={id}
          ref={ref}
          rows={1}
          value={draft}
          placeholder={skill ? t("chat.placeholderSkill") : running ? t("chat.placeholderRunning") : (placeholder ?? t("chat.placeholderNew"))}
          onChange={(e) => {
            // Closing the list counts until the slash is gone.
            if (slashWords(draft) === undefined || slashWords(e.target.value) === undefined) setNotNow(false);
            setDraft(draftKey, e.target.value);
          }}
          onPaste={(e) => {
            if (e.clipboardData.files.length) {
              e.preventDefault();
              void addFiles(e.clipboardData.files);
            }
          }}
          onKeyDown={(e) => {
            if (typed !== undefined) {
              if (skillKeys.current?.press(e)) return;
              // The list is still on its way, so Enter waits for it instead of sending a slash.
              if (!skillKeys.current && e.key === "Enter" && skillsToStart(skills, typed).length) return e.preventDefault();
            }
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && !window.matchMedia("(pointer: coarse)").matches) {
              e.preventDefault();
              void submit();
            } else if (e.key === "Escape" && running) {
              e.preventDefault();
              onStop?.();
            }
          }}
        />
        <div className="composer-tools">
          <input ref={fileRef} type="file" multiple hidden onChange={(e) => (void addFiles(e.target.files), (e.target.value = ""))} />
          <Tip label={t("chat.attachFiles")}>
            <button type="button" className="composer-button" aria-label={t("chat.attachFiles")} onClick={() => fileRef.current?.click()}>
              <Paperclip className="size-5" />
            </button>
          </Tip>
          <Tip label={t("chat.skills")}>
            <button ref={skillsButton} type="button" data-skills-button="" className="composer-button" aria-label={t("chat.skills")} aria-haspopup="dialog" aria-expanded={Boolean(picking)} onClick={() => setPicking(!picking)}>
              <Wand className="size-5" />
            </button>
          </Tip>
          {modelSlot}
        </div>
        <PluginComposerActions draftKey={draftKey} onSend={onSend} enabledPluginIds={enabledPluginIds} />
        {onVoice && !talking && (
          <Tip label={t("chat.talkInstead")}>
            <button type="button" className="composer-button" aria-label={t("chat.talkInstead")} onClick={onVoice}>
              <AudioLines className="size-5" />
            </button>
          </Tip>
        )}
        {running && (
          <Tip label={t("chat.stopEsc")}>
            <button type="button" aria-label={t("common.stop")} onClick={onStop} className={cn("composer-button", !canSend && "bg-ink! text-surface!")}>
              <Square className="size-4 fill-current" />
            </button>
          </Tip>
        )}
        {(!running || canSend) && (
          <Tip label={running ? t("chat.sendNow") : t("chat.send")}>
            <button type="button" aria-label={t("chat.sendMessage")} disabled={!canSend} onClick={() => void submit()} className="composer-button composer-send">
              <ArrowUp className="size-5" strokeWidth={2.2} />
            </button>
          </Tip>
        )}
      </div>

      {(picking || typed !== undefined) && (
        <OverlayErrorBoundary onError={closeSkills}>
          <Suspense fallback={null}>
            <SkillMenu typed={picking ? undefined : typed} anchor={shell} from={picking ? skillsButton : undefined} keys={skillKeys} onPick={pickSkill} onClose={closeSkills} />
          </Suspense>
        </OverlayErrorBoundary>
      )}

      {dragging && (
        <div className="pointer-events-none absolute inset-0 grid place-items-center rounded-2xl bg-accent-soft/90 text-sm font-medium text-accent" aria-hidden>
          {t("chat.dropFiles")}
        </div>
      )}
      </div>
    </div>
  );
}
