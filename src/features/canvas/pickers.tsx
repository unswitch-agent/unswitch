import { NotebookPen } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import { ArtifactIcon, artifactLabel } from "@/design/icons";
import { Modal, Notice, Spinner, TextInput } from "@/design/ui";
import { relativeTimeMidSentence } from "@/lib/format";
import { useLocale, useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { useDock } from "./dock-store";
import { useNotePaths } from "./hooks";

interface Choice { id: string; title: string; detail?: string; icon: ReactNode }

function Picker({ title, empty, choices, onPick, onClose }: { title: string; empty: string; choices: Choice[] | null; onPick: (id: string) => void; onClose: () => void }) {
  const t = useT();
  const [query, setQuery] = useState("");
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = choices?.filter(({ title: name, detail }) => words.every(word => `${name} ${detail ?? ""}`.toLowerCase().includes(word)));
  return (
    <Modal open onOpenChange={open => { if (!open) onClose(); }} title={title}>
      <TextInput type="search" autoFocus value={query} onChange={e => setQuery(e.target.value)} placeholder={t("canvas.pick.search")} aria-label={t("canvas.pick.search")} />
      {!shown ? <div className="grid h-24 place-items-center"><Spinner /></div> : shown.length ? (
        <ul className="mt-3 space-y-0.5">
          {shown.map(choice => (
            <li key={choice.id}>
              <button type="button" onClick={() => onPick(choice.id)} className="flex min-h-11 w-full items-center gap-3 rounded-xl px-3 py-1.5 text-left text-sm hover:bg-hover">
                <span className="shrink-0 text-ink-3" aria-hidden>{choice.icon}</span>
                <span className="min-w-0 flex-1">
                  <bdi className="block truncate text-ink">{choice.title}</bdi>
                  {choice.detail && <bdi className="block truncate text-xs text-ink-3">{choice.detail}</bdi>}
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : <p className="py-8 text-center text-sm text-ink-3">{choices?.length ? t("canvas.pick.none") : empty}</p>}
    </Modal>
  );
}

export function NotePicker(props: { onPick: (path: string) => void; onClose: () => void }) {
  const notion = useApp(s => s.settings.notes?.provider === "notion");
  return notion ? <NotesUnavailable {...props} notion /> : <NoteList {...props} />;
}

function NotesUnavailable({ notion, onClose }: { notion?: boolean; onClose: () => void }) {
  const t = useT();
  return (
    <Modal open onOpenChange={open => { if (!open) onClose(); }} title={t("canvas.note.choose")}>
      <Notice tone={notion ? "neutral" : "bad"}>{t(notion ? "notes.drawer.notionNotice" : "notes.loadError")}</Notice>
    </Modal>
  );
}

function NoteList({ onPick, onClose }: { onPick: (path: string) => void; onClose: () => void }) {
  const t = useT();
  const { paths, failed } = useNotePaths();
  const notes = useMemo(() => paths?.map(path => {
    const parts = path.split("/");
    const name = parts.pop() ?? path;
    return { id: path, title: name.replace(/\.md$/i, ""), icon: <NotebookPen className="size-4" />, ...(parts.length ? { detail: parts.join("/") } : {}) };
  }) ?? null, [paths]);
  if (failed) return <NotesUnavailable onClose={onClose} />;
  return <Picker title={t("canvas.note.choose")} empty={t("canvas.pick.noNotes")} choices={notes} onPick={onPick} onClose={onClose} />;
}

/** Only files in the dock's own project, or Personal, can be opened in it. */
export function FilePicker({ onPick, onClose }: { onPick: (artifactId: string) => void; onClose: () => void }) {
  const t = useT();
  const locale = useLocale();
  const projectId = useDock(s => s.dock?.projectId ?? null);
  const artifacts = useApp(s => s.artifacts);
  const files = useMemo(() => artifacts.filter(item => (item.projectId ?? null) === projectId).map(({ id, title, kind, createdAt }): Choice =>
    ({ id, title, detail: t("artifact.createdTime", { kind: artifactLabel(kind, locale), when: relativeTimeMidSentence(createdAt, locale) }), icon: <ArtifactIcon kind={kind} size="xs" /> })), [artifacts, locale, projectId, t]);
  return <Picker title={t("canvas.file.choose")} empty={t("canvas.pick.noFiles")} choices={files} onPick={onPick} onClose={onClose} />;
}
