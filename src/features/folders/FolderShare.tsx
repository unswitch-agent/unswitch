import { Button, cn, IconButton, Modal, Notice, Select, Spinner, TextInput } from "@/design/ui";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { attempt, useApp } from "@/lib/store";
import { scheduledConnectorEnabled } from "@shared/scheduled-connectors";
import type { FolderGrant, FolderListing } from "@shared/types";
import { shownPath } from "@shared/windows-paths";
import { ChevronRight, CornerLeftUp, FolderClosed, FolderPlus, RefreshCw, ShieldCheck, Trash2, TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { ConfirmOnComputer } from "./ConfirmOnComputer";

export type FolderPermissionMode = "read" | "ask" | "never";

export function FolderPermission({ value, label, onChange }: { value: FolderPermissionMode; label: string; onChange: (v: FolderPermissionMode) => void }) {
  const t = useT();
  return <label data-hands="" className="block w-full min-w-0 text-sm">
    <span className="block font-semibold [overflow-wrap:anywhere]">{label}</span>
    <Select value={value} onChange={chosen => onChange(chosen as FolderPermissionMode)} className="mt-1">
      <option value="read">{t("folders.modeRead")}</option>
      <option value="ask">{t("folders.askBeforeChange")}</option>
      <option value="never">{t("folders.neverAsk")}</option>
    </Select>
    <span className="mt-1 block text-ink-3">{t(value === "read" ? "folders.readHint" : value === "ask" ? "folders.writeHint" : "folders.neverHint")}</span>
  </label>;
}

export function folderPermissionPatch(mode: FolderPermissionMode): Pick<FolderGrant, "mode" | "writePolicy"> {
  return { mode: mode === "read" ? "read" : "write", writePolicy: mode === "never" ? "never" : "ask" };
}

function PathText({ path: folder, className }: { path: string; className?: string }) {
  const path = shownPath(folder);
  return (
    <span className={cn("block break-all font-mono text-xs text-ink-3", className)} title={path}>
      <bdi>{path}</bdi>
    </span>
  );
}

export interface FolderPickerProps {
  open: boolean;
  onClose: () => void;
  /** When set, picks a directory path without adding a folder grant directly (e.g. Obsidian vault). */
  onSelectPath?: (path: string) => void | Promise<void>;
  initialPath?: string;
  title?: string;
  description?: string;
  confirmLabel?: string;
}

export function FolderPicker({ open, onClose, onSelectPath, initialPath, title, description, confirmLabel }: FolderPickerProps) {
  const t = useT();
  const [listing, setListing] = useState<FolderListing | null>(null);
  const [loading, setLoading] = useState(false);
  const [typed, setTyped] = useState("");
  const [mode, setMode] = useState<FolderPermissionMode>("ask");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const asked = useRef(0);

  const go = useCallback(async (path?: string) => {
    // Only the folder asked for last is shown, whichever answer comes first.
    const mine = ++asked.current;
    setLoading(true);
    setError(null);
    try {
      const next = await api.browseFolders(path);
      if (mine !== asked.current) return;
      setListing(next);
      setTyped(next.path);
    } catch (err) {
      if (mine === asked.current) setError(err instanceof Error ? err.message : t("folders.openError"));
    } finally {
      if (mine === asked.current) setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    if (open) {
      setMode("ask");
      void go(initialPath || undefined);
    }
  }, [open, initialPath, go]);

  const share = async () => {
    if (!listing) return;
    setSaving(true);
    setError(null);
    try {
      if (onSelectPath) {
        await onSelectPath(listing.path);
      } else {
        useApp.getState().set({ folders: await api.addFolder(listing.path, folderPermissionPatch(mode).mode, folderPermissionPatch(mode).writePolicy) });
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("folders.shareError"));
    } finally {
      setSaving(false);
    }
  };

  const blocked = listing?.shareable === false;

  return (
    <Modal
      open={open} voice="hands"
      onOpenChange={(o) => !o && onClose()}
      title={title ?? t("folders.modalTitle")}
      description={description ?? t("folders.modalDesc")}
      size="lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" loading={saving} disabled={!listing || loading || blocked} onClick={share}>
            {confirmLabel ?? t("folders.shareThis")}
          </Button>
        </>
      }
    >
      <div className="flex flex-wrap gap-2">
        {listing?.shortcuts.map((s) => (
          <button
            key={s.path}
            type="button"
            onClick={() => void go(s.path)}
            className={cn(
              "h-9 rounded-md border px-3.5 text-[0.875rem] font-semibold transition-colors",
              listing.path === s.path ? "border-accent bg-accent-soft text-accent" : "border-line-strong text-ink-2 hover:bg-hover hover:text-ink",
            )}
          >
            {s.name}
          </button>
        ))}
      </div>

      <form
        className="mt-3 flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void go(typed);
        }}
      >
        <TextInput value={typed} onChange={(e) => setTyped(e.target.value)} aria-label={t("folders.pathAria")} spellCheck={false} autoComplete="off" className="h-10 font-mono text-[0.875rem]" />
        <Button type="submit">{t("common.go")}</Button>
      </form>

      <div className="mt-3 h-64 overflow-y-auto rounded-2xl bg-surface" aria-busy={loading}>
        {loading && !listing ? (
          <div className="grid h-full place-items-center">
            <Spinner />
          </div>
        ) : (
          <ul className="divide-y divide-line">
            {listing?.parent && (
              <li>
                <button type="button" onClick={() => void go(listing.parent!)} className="flex min-h-11 w-full items-center gap-3 px-3.5 text-left text-sm text-ink-2 hover:bg-hover">
                  <CornerLeftUp className="size-4 text-ink-3" aria-hidden />
                  {t("folders.upOneLevel")}
                </button>
              </li>
            )}
            {listing?.folders.map((f) => (
              <li key={f.path}>
                <button type="button" onClick={() => void go(f.path)} className="group flex min-h-11 w-full items-center gap-3 px-3.5 text-left text-sm text-ink hover:bg-hover">
                  <FolderClosed className="size-4 shrink-0 text-ink-3" aria-hidden />
                  <span className="min-w-0 flex-1 truncate">{f.name}</span>
                  <ChevronRight className="size-4 shrink-0 text-ink-3 opacity-0 group-hover:opacity-100" aria-hidden />
                </button>
              </li>
            ))}
            {listing && listing.folders.length === 0 && <li className="px-3.5 py-6 text-center text-sm text-ink-3">{t(listing.unreadable ? "folders.unreadable" : "folders.noSubfolders")}</li>}
          </ul>
        )}
      </div>

      <ConfirmOnComputer waiting={open && (loading || saving)} className="mt-3" />

      <div className="mt-4 rounded-2xl bg-sunken p-3.5">
        <p className="text-[0.875rem] font-semibold text-ink">{onSelectPath ? t("notes.selectedFolder") : t("folders.folderToShare")}</p>
        {listing && <PathText path={listing.path} className="mt-0.5 text-ink-2" />}
        {!onSelectPath && (
          <>
            <div className="mt-3">
              <FolderPermission label={t("folders.modeAria")} value={mode} onChange={setMode} />
            </div>
          </>
        )}
      </div>

      {blocked && (
        <Notice tone="warn" className="mt-3" icon={<TriangleAlert className="size-4" />}>
          {listing?.reason ?? t("folders.blockedFallback")}
        </Notice>
      )}
      {error && (
        <Notice tone="bad" className="mt-3" icon={<TriangleAlert className="size-4" />}>
          {error}
        </Notice>
      )}
    </Modal>
  );
}

export function FolderShare({ compact }: { compact?: boolean }) {
  const t = useT();
  const folders = useApp((s) => s.folders);
  const scheduled = useApp(s => scheduledConnectorEnabled(s.settings?.scheduledConnectors, "local-files"));
  const runtime = useApp((s) => s.runtime);
  const [picking, setPicking] = useState(false);
  const [checking, setChecking] = useState<string | null>(null);
  const [changing, setChanging] = useState<string | null>(null);

  const checkAccess = async (id: string) => {
    setChecking(id);
    const next = await attempt(() => api.reconnectFolder(id));
    setChecking(null);
    if (next) {
      useApp.getState().set({ folders: next });
      useApp.getState().toast(t("folders.accessConfirmed"), "ok");
    }
  };
  const patch = async (id: string, change: Partial<Pick<FolderGrant, "mode" | "writePolicy">>) => {
    setChanging(id);
    const next = await attempt(() => api.patchFolder(id, change));
    setChanging(null);
    if (next) useApp.getState().set({ folders: next });
  };
  const remove = async (id: string) => {
    const next = await attempt(() => api.removeFolder(id));
    if (next) useApp.getState().set({ folders: next });
  };

  const sandboxBlocked = runtime?.sandbox === "blocked";
  const engineLabel =
    runtime?.sandboxEngine === "macos-seatbelt"
      ? t("folders.sandboxEngine.macos")
      : runtime?.sandboxEngine === "linux-bwrap"
        ? t("folders.sandboxEngine.linux")
        : "";

  return (
    <div data-hands="">
      {sandboxBlocked && (
        <Notice tone="bad" title={t("folders.sandboxBlockedTitle")} className="mb-3" icon={<TriangleAlert className="size-4" />}>
          <p>{runtime.sandboxDetail}</p>
          {runtime.sandboxRemediation && <p className="mt-1 text-ink-2">{runtime.sandboxRemediation}</p>}
        </Notice>
      )}
      {folders.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-line-strong px-5 py-8 text-center">
          <p className="font-semibold text-ink">{t("folders.noneTitle")}</p>
          <p className="mx-auto mt-1 max-w-sm text-sm text-ink-3">{t("folders.noneBody")}</p>
          <Button variant="primary" className="mt-4" disabled={sandboxBlocked} icon={<FolderPlus className="size-4" />} onClick={() => setPicking(true)}>
            {t("folders.shareButton")}
          </Button>
        </div>
      ) : (
        <>
          <ul className="divide-y divide-line rounded-2xl bg-surface">
            {folders.map((f) => (
              <li key={f.id} className="p-4">
                <div className="flex items-start gap-3">
                  <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-sunken text-ink-2" aria-hidden>
                    <FolderClosed className="size-5" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p id={`folder-name-${f.id}`} className="truncate font-semibold text-ink">{f.name}</p>
                    <PathText path={f.path} />
                  </div>
                  <IconButton label={t("folders.stopSharing", { name: f.name })} disabled={checking !== null} onClick={() => void remove(f.id)}>
                    <Trash2 className="size-4.5" />
                  </IconButton>
                </div>
                <fieldset disabled={checking !== null || changing !== null} className="mt-3 min-w-0 sm:pl-13">
                  {f.requiresReauthorization ? <p className="text-sm text-ink-2">{t("folders.reauthorize")}</p> : (
                    <>
                      <FolderPermission label={t("folders.accessAria", { name: f.name })} value={f.mode === "read" ? "read" : f.writePolicy} onChange={v => void patch(f.id, folderPermissionPatch(v))} />
                      <ConfirmOnComputer waiting={changing === f.id} className="mt-1" />
                      <p className="mt-1 text-[0.875rem] text-ink-3">
                        {scheduled ? t("folders.scheduleSummary", { policy: t(`schedules.folder.policy.${f.scheduledPolicy ?? "inherit"}`) }) : t("schedules.folder.inactive")}
                      </p>
                      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
                        <Button
                          size="sm"
                          variant="ghost"
                          className="-ml-3 min-h-11"
                          icon={<RefreshCw className="size-4" aria-hidden />}
                          aria-describedby={`folder-name-${f.id}`}
                          disabled={sandboxBlocked}
                          loading={checking === f.id}
                          onClick={() => void checkAccess(f.id)}
                        >
                          {t("folders.checkAccess")}
                        </Button>
                        {checking === f.id && <span role="status" className="text-sm text-ink-2">{t("folders.checkingAccess")}</span>}
                      </div>
                    </>
                  )}
                </fieldset>
              </li>
            ))}
          </ul>
          <Button className="mt-3" disabled={sandboxBlocked || checking !== null} icon={<FolderPlus className="size-4" />} onClick={() => setPicking(true)}>
            {t("folders.shareAnother")}
          </Button>
        </>
      )}

      {!compact && runtime?.sandbox === "os" && (
        <p className="mt-4 flex items-start gap-2 text-[0.875rem] leading-relaxed text-ink-3">
          <ShieldCheck className="mt-0.5 size-4 shrink-0 text-ok" aria-hidden />
          <span>{t("folders.sandboxActive", { engine: engineLabel })}</span>
        </p>
      )}

      <FolderPicker open={picking} onClose={() => setPicking(false)} />
    </div>
  );
}
