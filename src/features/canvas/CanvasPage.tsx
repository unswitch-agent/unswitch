import type { DockSummary } from "@shared/docks";
import { Copy, Ellipsis, FolderClosed, PanelsTopLeft, Pencil, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { Link, useNavigate } from "react-router";
import { Button, buttonClass, EmptyState, IconButton, Menu, MenuItem, MenuSeparator, Notice, Page, Spinner } from "@/design/ui";
import { api } from "@/lib/api";
import { relativeTimeMidSentence } from "@/lib/format";
import { useLocale, useT } from "@/lib/i18n";
import { attempt, useApp } from "@/lib/store";
import { CopyDock, DeleteDock, RenameDock } from "./DockDialogs";
import { useDocks } from "./hooks";

export function CanvasPage() {
  const t = useT();
  const on = useApp(s => s.settings.canvas === true);
  if (on) return <Docks />;
  return (
    <Page title={t("nav.canvas")}>
      <EmptyState icon={<PanelsTopLeft className="size-5" aria-hidden />} title={t("canvas.offTitle")}
        action={<Link to="/settings?section=appearance" className={buttonClass({ variant: "primary" })}>{t("canvas.openSettings")}</Link>}>
        {t("canvas.offBody")}
      </EmptyState>
    </Page>
  );
}

function Docks() {
  const t = useT();
  const locale = useLocale();
  const navigate = useNavigate();
  const projects = useApp(s => s.projects);
  const { docks, failed, reload } = useDocks();
  const [creating, setCreating] = useState(false);
  const [dialog, setDialog] = useState<{ kind: "rename" | "copy" | "delete"; dock: DockSummary } | null>(null);

  const create = async () => {
    setCreating(true);
    const dock = await attempt(() => api.createDock({ name: t("canvas.untitled"), projectId: null }));
    setCreating(false);
    if (dock) navigate(`/canvas/${dock.id}`);
  };
  const add = <Button variant="primary" className="min-h-11" disabled={creating} icon={<Plus className="size-4" aria-hidden />} onClick={() => void create()}>{t("canvas.new")}</Button>;
  const close = () => setDialog(null);
  return (
    <Page title={t("nav.canvas")} description={t("canvas.description")} actions={!!docks?.length && add}>
      {failed && <Notice tone="bad" className="mb-4" action={<Button size="sm" onClick={reload}>{t("common.tryAgain")}</Button>}>{t("canvas.listFailed")}</Notice>}
      {!docks ? !failed && <div className="grid h-32 place-items-center"><Spinner /></div> : docks.length ? (
        <ul className="grid gap-3 sm:grid-cols-2">
          {docks.map(dock => {
            const project = projects.find(({ id }) => id === dock.projectId);
            return (
              <li key={dock.id} className="relative">
                <Link to={`/canvas/${dock.id}`} className="block h-full rounded-2xl border border-line bg-surface p-5 pr-14 transition-[border-color,box-shadow] duration-150 hover:border-line-strong hover:shadow-float">
                  <h2 className="truncate text-base font-semibold text-ink"><bdi>{dock.name}</bdi></h2>
                  <p className="mt-2 flex items-center gap-1.5 text-[0.8125rem] text-ink-3">
                    <FolderClosed className="size-3.5 shrink-0" aria-hidden /><span className="truncate">{project?.name ?? t("canvas.personal")}</span>
                  </p>
                  <p className="mt-0.5 text-[0.8125rem] text-ink-3">{t("canvas.updated", { when: relativeTimeMidSentence(dock.updatedAt, locale) })}</p>
                </Link>
                <div className="absolute top-3 right-3">
                  <Menu align="end" trigger={<IconButton label={t("canvas.options", { title: dock.name })} tip={false} className="pointer-coarse:size-11"><Ellipsis className="size-4.5" /></IconButton>}>
                    <MenuItem icon={<Pencil className="size-4" />} onSelect={() => setDialog({ kind: "rename", dock })}>{t("common.rename")}</MenuItem>
                    <MenuItem icon={<Copy className="size-4" />} onSelect={() => setDialog({ kind: "copy", dock })}>{t("canvas.copy.action")}</MenuItem>
                    <MenuSeparator />
                    <MenuItem danger icon={<Trash2 className="size-4" />} onSelect={() => setDialog({ kind: "delete", dock })}>{t("common.delete")}</MenuItem>
                  </Menu>
                </div>
              </li>
            );
          })}
        </ul>
      ) : <EmptyState icon={<PanelsTopLeft className="size-5" aria-hidden />} title={t("canvas.emptyTitle")} action={add}>{t("canvas.emptyBody")}</EmptyState>}
      {dialog?.kind === "rename" && <RenameDock dock={dialog.dock} onClose={close} />}
      {dialog?.kind === "copy" && <CopyDock dock={dialog.dock} onClose={close} />}
      {dialog?.kind === "delete" && <DeleteDock dock={dialog.dock} onClose={close} />}
    </Page>
  );
}
