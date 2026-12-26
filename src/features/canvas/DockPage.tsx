import { groupsOf } from "@shared/dock-layout";
import { MAX_DOCK_PANELS, type Dock, type NewDockPanel } from "@shared/docks";
import { ArrowLeft, Calculator, Copy, Ellipsis, FileText, NotebookPen, PanelsTopLeft, Pencil, Plus, Square, Trash2, Undo2 } from "lucide-react";
import { Suspense, useCallback, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { NavToggle } from "@/app/Shell";
import { lazyImport } from "@/design/ErrorBoundary";
import { Button, buttonClass, cn, EmptyState, IconButton, Menu, MenuItem, MenuSeparator, Notice, Spinner, StatusPill } from "@/design/ui";
import { reviewChat } from "@/features/chat/review-chat";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { attempt, useApp } from "@/lib/store";
import { canUndo, chatPanelOf, markUsed, openPanel, reloadDock, saveAsCopy, showPanel, undoLayout, useDock } from "./dock-store";
import { CopyDock, DeleteDock, RenameDock } from "./DockDialogs";
import { useAddedNotice, useDockFocus, useInView, useOpenDock, useResultsHere, useShape } from "./hooks";
import { PanelLayer, PanelSlot } from "./panel-layer";
import { PanelMenu } from "./PanelMenu";
import { PanelBody, useLinkedChat } from "./panels";
import { FilePicker, NotePicker } from "./pickers";
import { starterCalculator } from "./starter";
import { usePanelTitle } from "./titles";

const DockGrid = lazyImport(() => import("./DockGrid"), m => m.DockGrid);

export function DockPage() {
  const { dockId = "" } = useParams();
  return <OpenDock key={dockId} id={dockId} />;
}

function OpenDock({ id }: { id: string }) {
  const t = useT();
  const status = useDock(s => s.id === id ? s.status : "loading");
  const dock = useDock(s => s.id === id ? s.dock : null);
  useOpenDock(id);

  if (status === "ready" && dock) return <View dock={dock} />;
  return (
    <div className="flex h-full flex-col">
      <header className="flex h-12 shrink-0 items-center px-3"><NavToggle /></header>
      {status === "loading" ? <div className="grid flex-1 place-items-center"><Spinner /></div> : (
        <div className="mx-auto w-full max-w-md px-6 pt-[12vh]">
          <EmptyState icon={<PanelsTopLeft className="size-5" aria-hidden />} title={t(status === "gone" ? "canvas.gone" : "canvas.failed")}
            action={status === "gone" ? <Link to="/canvas" className={buttonClass({ variant: "primary" })}>{t("canvas.back")}</Link> : <Button variant="primary" onClick={reloadDock}>{t("common.tryAgain")}</Button>}>
            {t(status === "gone" ? "canvas.goneBody" : "canvas.failedBody")}
          </EmptyState>
        </div>
      )}
    </div>
  );
}

function View({ dock }: { dock: Dock }) {
  const t = useT();
  const title = usePanelTitle();
  const area = useRef<HTMLDivElement>(null);
  const shape = useShape(area);
  const phone = shape === "phone";
  const phonePanel = useDock(s => s.phonePanel);
  const collapsed = useDock(s => s.chatCollapsed);
  const maximized = useDock(s => s.maximized);
  const added = useDock(s => s.added);
  const chatId = useLinkedChat();
  const chat = chatPanelOf(dock);

  useDockFocus(dock.id, chatId);
  useResultsHere(dock);

  const visible = (id: string) => phone ? phonePanel === id
    : !(collapsed && id === chat && dock.panels.length > 1) && (maximized ? maximized === id : groupsOf(dock.layout).some(({ active }) => active === id));
  const addedVisible = !!added && visible(added);
  useAddedNotice(addedVisible);

  const ids = useMemo(() => dock.panels.map(({ id }) => id), [dock.panels]);
  const body = useCallback((id: string) => <PanelBody id={id} />, []);
  return (
    <div className="canvas-view flex h-full min-w-0 flex-col bg-bg">
      <Header dock={dock} phone={phone} />
      <Conflict dock={dock} />
      {dock.layoutLost && <div className="shrink-0 px-3 py-2"><Notice tone="warn">{t("canvas.layoutLost")}</Notice></div>}
      <div ref={area} data-dock-view={shape} className="relative min-h-0 flex-1">
        {phone ? <PhoneDock dock={dock} current={phonePanel ?? chat} /> : <Suspense fallback={null}><DockGrid dock={dock} narrow={shape === "narrow"} /></Suspense>}
        <PanelLayer ids={ids} title={title} onUse={markUsed}>{body}</PanelLayer>
      </div>
      <p role="status" className="sr-only">{added ? t("canvas.added", { title: title(added) }) : ""}</p>
      {added && !addedVisible && (
        <div className="flex shrink-0 items-center gap-2 border-t border-line bg-accent-soft px-3 py-1.5 text-sm">
          <p className="min-w-0 flex-1 truncate">{t("canvas.added", { title: title(added) })}</p>
          <Button className="min-h-11" size="sm" onClick={() => showPanel(added)}>{t("canvas.show")}</Button>
        </div>
      )}
      {!visible(chat) && <ChatBar chatId={chatId} chatPanel={chat} />}
    </div>
  );
}

function Header({ dock, phone }: { dock: Dock; phone: boolean }) {
  const t = useT();
  const navigate = useNavigate();
  const save = useDock(s => s.save);
  const undoable = useDock(canUndo);
  const [dialog, setDialog] = useState<"rename" | "copy" | "delete" | "note" | "file" | null>(null);
  const close = () => setDialog(null);
  const full = dock.panels.length >= MAX_DOCK_PANELS;
  const open = (panel: NewDockPanel) => { close(); void openPanel(panel); };
  return (
    <header className="flex h-12 shrink-0 items-center gap-1 px-2">
      <NavToggle />
      <Link to="/canvas" aria-label={t("canvas.back")} className="grid size-9 shrink-0 place-items-center rounded-xl text-ink-2 hover:bg-hover hover:text-ink pointer-coarse:size-11"><ArrowLeft className="size-4.5" aria-hidden /></Link>
      <h1 className="min-w-0 truncate px-1 font-display text-[1.3125rem] text-ink"><bdi>{dock.name}</bdi></h1>
      <p role="status" className={cn("shrink-0 px-1 text-xs", save === "saved" || save === "saving" ? "text-ink-3" : "text-warn", phone && save === "saved" && "sr-only")}>
        {t(save === "saving" ? "canvas.save.saving" : save === "saved" ? "canvas.save.saved" : "canvas.save.unsaved")}
      </p>
      <span className="flex-1" />
      {!phone && <IconButton label={t("canvas.undoLayout")} disabled={!undoable} onClick={undoLayout}><Undo2 className="size-4.5" /></IconButton>}
      <Menu align="end" trigger={phone ? <IconButton label={t("canvas.add")} tip={false}><Plus className="size-4.5" /></IconButton>
        : <Button size="sm" className="shrink-0 pointer-coarse:min-h-11" icon={<Plus className="size-4" aria-hidden />}>{t("canvas.add")}</Button>}>
        <MenuItem disabled={full} icon={<NotebookPen className="size-4" />} onSelect={() => setDialog("note")}>{t("canvas.panel.note")}</MenuItem>
        <MenuItem disabled={full} icon={<FileText className="size-4" />} onSelect={() => setDialog("file")}>{t("canvas.addFile")}</MenuItem>
        <MenuItem disabled={full} icon={<Calculator className="size-4" />} hint={full ? t("canvas.full", { count: MAX_DOCK_PANELS }) : undefined}
          onSelect={() => open({ type: "calculator", calculator: starterCalculator(t) })}>{t("canvas.panel.calculator")}</MenuItem>
      </Menu>
      <Menu align="end" trigger={<IconButton label={t("canvas.dockOptions")} tip={false}><Ellipsis className="size-4.5" /></IconButton>}>
        <MenuItem icon={<Pencil className="size-4" />} onSelect={() => setDialog("rename")}>{t("common.rename")}</MenuItem>
        <MenuItem icon={<Copy className="size-4" />} onSelect={() => setDialog("copy")}>{t("canvas.copy.action")}</MenuItem>
        <MenuSeparator />
        <MenuItem danger icon={<Trash2 className="size-4" />} onSelect={() => setDialog("delete")}>{t("common.delete")}</MenuItem>
      </Menu>
      {dialog === "note" && <NotePicker onPick={path => open({ type: "note", path })} onClose={close} />}
      {dialog === "file" && <FilePicker onPick={artifactId => open({ type: "file", artifactId })} onClose={close} />}
      {dialog === "rename" && <RenameDock dock={dock} onClose={close} />}
      {dialog === "copy" && <CopyDock dock={dock} onClose={close} />}
      {dialog === "delete" && <DeleteDock dock={dock} onClose={close} onDeleted={() => navigate("/canvas", { replace: true })} />}
    </header>
  );
}

/** Someone else changed what this window was changing. Nothing here is saved until the person chooses. */
function Conflict({ dock }: { dock: Dock }) {
  const t = useT();
  const navigate = useNavigate();
  const conflict = useDock(s => s.save === "conflict");
  const [busy, setBusy] = useState(false);
  if (!conflict) return null;
  const copy = async () => {
    setBusy(true);
    const id = await saveAsCopy(t("canvas.copy.name", { name: dock.name }).slice(0, 80));
    setBusy(false);
    if (id) navigate(`/canvas/${id}`);
  };
  return (
    <div role="alert" className="shrink-0 border-b border-line bg-surface px-3 py-2">
      <Notice tone="warn">
        <p>{t("canvas.conflict")}</p>
        <div className="mt-2 flex flex-wrap gap-2">
          <Button size="sm" className="min-h-11" variant="primary" onClick={reloadDock}>{t("common.reload")}</Button>
          <Button size="sm" className="min-h-11" disabled={busy} onClick={() => void copy()}>{t("canvas.saveAsCopy")}</Button>
        </div>
      </Notice>
    </div>
  );
}

function PhoneDock({ dock, current }: { dock: Dock; current: string }) {
  const t = useT();
  const title = usePanelTitle();
  const panel = dock.panels.find(({ id }) => id === current);
  const tab = useInView(current);
  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 items-center border-b border-line bg-sunken pr-1">
        <nav aria-label={t("canvas.panels")} className="flex min-w-0 flex-1 gap-1 overflow-x-auto px-2 py-1">
          {dock.panels.map(item => (
            <button key={item.id} ref={item.id === current ? tab : undefined} type="button" aria-current={item.id === current ? "true" : undefined} onClick={() => showPanel(item.id)}
              className={cn("min-h-11 max-w-40 shrink-0 truncate rounded-lg px-3 text-sm", item.id === current ? "bg-surface font-medium text-ink" : "text-ink-2")}><bdi>{title(item)}</bdi></button>
          ))}
        </nav>
        {panel && <PanelMenu panel={panel} />}
      </div>
      <div className="min-h-0 flex-1"><PanelSlot key={current} id={current} /></div>
    </div>
  );
}

/** Shown whenever the chat is out of sight, so a review and Stop stay one press away. It never opens the chat by itself. */
function ChatBar({ chatId, chatPanel }: { chatId: string | null; chatPanel: string }) {
  const t = useT();
  const chat = useApp(s => s.chats.find(({ id }) => id === chatId));
  const pending = useApp(s => !!s.pendingPermission && (!s.pendingPermission.chatId || s.pendingPermission.chatId === chatId));
  const review = !!chat?.waiting || pending;
  const open = () => {
    showPanel(chatPanel);
    // Focus follows, because this bar goes away.
    requestAnimationFrame(() => {
      document.getElementById(`panel-${chatPanel}`)?.focus({ preventScroll: true });
      if (review && chatId) reviewChat(chatId);
    });
  };
  return (
    <div className="safe-b flex min-h-14 shrink-0 items-center gap-2 border-t border-line bg-surface px-3 pt-1.5 [--safe-b:0.375rem]">
      <p role="status" className="min-w-0 flex-1 truncate text-sm text-ink-2">
        {review ? <StatusPill tone="warn">{t("canvas.reviewNeeded")}</StatusPill> : chat?.running ? <StatusPill tone="accent">{t("nav.working")}</StatusPill> : chat?.title ?? t("canvas.panel.chat")}
      </p>
      {chat?.running && <Button className="min-h-11" icon={<Square className="size-3.5 fill-current" aria-hidden />} onClick={() => void attempt(() => api.stop(chat.id))}>{t("common.stop")}</Button>}
      <Button className="min-h-11" variant={review ? "primary" : "secondary"} onClick={open}>{t(review ? "canvas.review" : "canvas.openChat")}</Button>
    </div>
  );
}
