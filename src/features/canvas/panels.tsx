import type { Dock, DockPanel } from "@shared/docks";
import type { SkillStart } from "@shared/saved-skills";
import type { Attachment, Chat } from "@shared/types";
import { FileQuestion, MessageSquare, NotebookPen, Undo2 } from "lucide-react";
import { memo, Suspense, useRef, useState } from "react";
import { ErrorBoundary, lazyImport } from "@/design/ErrorBoundary";
import { ArtifactIcon, artifactLabel } from "@/design/icons";
import { Button, EmptyState, IconButton, Spinner } from "@/design/ui";
import { ArtifactBody, ArtifactSave } from "@/features/chat/ArtifactPanel";
import { Conversation } from "@/features/chat/ChatPage";
import { Composer } from "@/features/chat/Composer";
import { PendingPermission } from "@/features/chat/DispatchPermissions";
import { ModelPicker } from "@/features/chat/ModelPicker";
import { NoteConflict } from "@/features/notes/NoteConflict";
import { useNote } from "@/features/notes/useNote";
import { api } from "@/lib/api";
import { dockDraftKey } from "@/lib/conversationCache";
import { relativeTimeMidSentence } from "@/lib/format";
import { useLocale, useT } from "@/lib/i18n";
import { attempt, useApp } from "@/lib/store";
import { CalculatorPanel } from "./CalculatorPanel";
import { changeDock, dockChanger, putInPanel, useDock } from "./dock-store";
import { useEditing } from "./hooks";
import { FilePicker, NotePicker } from "./pickers";
import { usePanelTitle } from "./titles";

const RichNoteEditor = lazyImport(() => import("@/features/notes/RichNoteEditor"), m => m.RichNoteEditor);
type PanelOf<Type extends DockPanel["type"]> = Extract<DockPanel, { type: Type }>;

const Loading = () => <div className="grid h-full place-items-center"><Spinner /></div>;

/** A panel whose note or file is missing, or was left behind when the dock was copied. */
function Missing({ panel, title, body }: { panel: PanelOf<"note"> | PanelOf<"file">; title: string; body?: string }) {
  const t = useT();
  const [choosing, setChoosing] = useState(false);
  const note = panel.type === "note";
  const point = (reference: { path: string } | { artifactId: string }) => {
    setChoosing(false);
    void changeDock([{ op: "point", panelId: panel.id, ...reference }]);
  };
  return (
    <div className="h-full overflow-y-auto p-5">
      <EmptyState icon={note ? <NotebookPen className="size-5" /> : <FileQuestion className="size-5" />} title={title}
        action={<Button className="min-h-11" variant="primary" onClick={() => setChoosing(true)}>{t(note ? "canvas.note.choose" : "canvas.file.choose")}</Button>}>
        {body}
      </EmptyState>
      {choosing && (note ? <NotePicker onPick={path => point({ path })} onClose={() => setChoosing(false)} /> : <FilePicker onPick={artifactId => point({ artifactId })} onClose={() => setChoosing(false)} />)}
    </div>
  );
}

function NotePanel({ panel }: { panel: PanelOf<"note"> }) {
  const t = useT();
  const title = usePanelTitle()(panel);
  const note = useNote(panel.path);
  // The assistant can't close a panel while it holds text that isn't saved.
  useEditing(panel.id, note.save !== "saved");
  if (!panel.path) return <Missing panel={panel} title={t("canvas.note.empty")} body={t("canvas.note.emptyBody")} />;
  if (note.status === "loading") return <Loading />;
  if (note.status === "failed") return <Missing panel={panel} title={t("canvas.note.missing")} body={panel.path} />;
  return (
    <div className="flex h-full min-h-0 flex-col">
      {note.save === "conflict" && <NoteConflict gone={note.gone} onResolve={note.resolve} />}
      <div className="min-h-0 flex-1">
        <Suspense fallback={<Loading />}>
          <RichNoteEditor key={panel.path} value={note.content} externalRevision={note.revision} placeholder={t("notes.richPlaceholder")} ariaLabel={title}
            onChange={note.edit} onSaveNow={() => void note.saveNow()} onBlurSave={() => void note.saveNow()} />
        </Suspense>
      </div>
      <p role="status" className="shrink-0 border-t border-line px-4 py-1.5 text-xs text-ink-3">
        {t(note.save === "saving" ? "canvas.save.saving" : note.save === "saved" ? "canvas.save.saved" : "canvas.save.unsaved")}
      </p>
    </div>
  );
}

function FilePanel({ panel, dock }: { panel: PanelOf<"file">; dock: Dock }) {
  const t = useT();
  const locale = useLocale();
  const chatId = useLinkedChat();
  const artifact = useApp(s => s.artifacts.find(item => item.id === panel.artifactId && (item.projectId ?? null) === dock.projectId));
  const before = useApp(s => s.artifacts.find(item => item.id === panel.previous && (item.projectId ?? null) === dock.projectId)?.id);
  if (!panel.artifactId) return <Missing panel={panel} title={t("canvas.file.empty")} body={t("canvas.file.emptyBody")} />;
  if (!artifact) return <Missing panel={panel} title={t("canvas.file.missing")} />;
  // A card in a chart can send a reply. In a dock that goes to the chat beside it, marked with the chart it came from.
  const shown = chatId && chatId !== artifact.chatId ? { ...artifact, chatId } : artifact;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex min-h-11 shrink-0 items-center gap-2.5 border-b border-line pr-1.5 pl-3">
        <ArtifactIcon kind={artifact.kind} size="xs" />
        <p className="min-w-0 flex-1 truncate text-xs text-ink-3">{t("artifact.createdTime", { kind: artifactLabel(artifact.kind, locale), when: relativeTimeMidSentence(artifact.createdAt, locale) })}</p>
        {before && <IconButton label={t("canvas.previousVersion")} onClick={() => void putInPanel(panel.id, before)}><Undo2 className="size-4.5" /></IconButton>}
        <ArtifactSave artifact={artifact} />
      </div>
      <div className="min-h-0 flex-1 [container-type:inline-size]">
        <ErrorBoundary compact resetKey={artifact.id}><ArtifactBody artifact={shown} /></ErrorBoundary>
      </div>
    </div>
  );
}

/** Until the first message, a dock has no conversation. Sending one creates it and links the two. */
function NewConversation({ dock }: { dock: Dock }) {
  const t = useT();
  const draftKey = dockDraftKey(dock.id);
  const pending = useApp(s => s.pendingModels[draftKey] ?? null);
  const effort = useApp(s => s.pendingEfforts[draftKey] ?? null);
  const made = useRef<Chat>(undefined);
  const start = async (): Promise<Chat | null> => {
    // The person may open another dock before this is done. The conversation still belongs to this one.
    const change = dockChanger();
    // A try that failed halfway left an empty conversation, which the next one uses.
    const known = useApp.getState().chats.some(({ id }) => id === made.current?.id) ? made.current : undefined;
    let chat = known ?? await attempt(() => api.createChat(dock.projectId));
    if (!chat) return null;
    made.current = chat;
    const { id } = chat;
    // Another model than the one on screen must never answer, so nothing is sent when this fails.
    if (known || pending || effort) chat = await attempt(() => api.patchChat(id, { model: pending, thinkingEffort: effort }));
    if (!chat) return null;
    const first = chat;
    useApp.setState(s => ({ chats: s.chats.some(item => item.id === id) ? s.chats.map(item => item.id === id ? first : item) : [first, ...s.chats],
      loaded: { ...s.loaded, [id]: true }, messages: { ...s.messages, [id]: s.messages[id] ?? [] } }));
    return await change([{ op: "link", chatId: id }]) ? first : null;
  };
  const send = async (text: string, attachments: Attachment[], skill?: SkillStart) => {
    const chat = await start();
    if (!chat) return false;
    const sent = await useApp.getState().send(chat.id, text, { attachments, skill });
    // The words stay in the composer of the conversation that now takes this one's place.
    if (sent === null) useApp.getState().setDraft(chat.id, text);
    return true;
  };
  return (
    <div className="flex h-full flex-col bg-bg">
      <div className="grid min-h-0 flex-1 place-items-center overflow-y-auto p-5">
        <div className="max-w-xs text-center text-sm text-ink-3"><MessageSquare className="mx-auto mb-2 size-5" aria-hidden />{t("canvas.chat.empty")}</div>
      </div>
      <PendingPermission />
      <div className="page-foot">
        <Composer draftKey={draftKey} placeholder={t("canvas.chat.placeholder")} onSend={send}
          onVoice={() => void start().then(chat => { if (chat && useDock.getState().id === dock.id) useApp.getState().set({ voiceFor: chat.id }); })}
          modelSlot={<ModelPicker pending={pending} onPending={model => useApp.getState().setPendingModel(draftKey, model)}
            pendingEffort={effort} onPendingEffort={value => useApp.getState().setPendingEffort(draftKey, value)} />} />
      </div>
    </div>
  );
}

/** Mounted once per panel, whatever the arrangement. */
export const PanelBody = memo(function PanelBody({ id }: { id: string }) {
  const dock = useDock(s => s.dock);
  const chatId = useLinkedChat();
  const panel = dock?.panels.find(item => item.id === id);
  if (!dock || !panel) return null;
  switch (panel.type) {
    case "chat": return chatId ? <Conversation key={chatId} chatId={chatId} docked /> : <NewConversation dock={dock} />;
    case "note": return <NotePanel panel={panel} />;
    case "file": return <FilePanel panel={panel} dock={dock} />;
    case "calculator": return <CalculatorPanel panel={panel} dock={dock} />;
  }
});

/** The dock's conversation, or null once it is deleted or moved to another project. */
export function useLinkedChat(): string | null {
  const dock = useDock(s => s.dock);
  return useApp(s => dock?.chatId && s.chats.some(chat => chat.id === dock.chatId && chat.projectId === dock.projectId) ? dock.chatId : null);
}
