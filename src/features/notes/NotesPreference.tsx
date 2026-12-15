import { AppIcon } from "@/design/icons";
import { Button, cn, Notice, Spinner, StatusPill } from "@/design/ui";
import { ComposioAccount } from "@/features/connections/ComposioAccount";
import { activeAccountsOf, displayAccount } from "@/features/connections/shared";
import { FolderPermission, FolderPicker, folderPermissionPatch, type FolderPermissionMode } from "@/features/folders/FolderShare";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { attempt, useApp } from "@/lib/store";
import type { NotesProvider, NotesWorkspace } from "@shared/types";
import { Brain, Check, FolderOpen, NotebookPen, TriangleAlert } from "lucide-react";
import { RadioGroup } from "radix-ui";
import { useEffect, useRef, useState } from "react";
import { vaultIssueHints } from "./vaultStatus";

type WorkspaceStatus = Pick<NotesWorkspace, "provider" | "rootPath" | "vaultIssue"> & { error?: string };

interface OptionCardProps {
  value: NotesProvider;
  selected: boolean;
  icon: React.ReactNode;
  title: string;
  badge?: string;
  description: string;
  saving?: boolean;
  children?: React.ReactNode;
}

function OptionCard({ value, selected, icon, title, badge, description, saving, children }: OptionCardProps) {
  return (
    <div
      className={cn(
        "rounded-2xl border bg-surface transition-colors",
        selected ? "border-accent bg-accent-soft/40" : "border-line-strong hover:border-accent-line",
      )}
    >
      <RadioGroup.Item
        value={value}
        className="flex w-full items-start gap-3.5 p-4 text-left"
      >
        <span className="shrink-0">{icon}</span>
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-2">
            <span className="font-semibold text-ink">{title}</span>
            {badge && (
              <span className="rounded-full bg-accent-soft px-2 py-0.5 text-[0.6875rem] font-semibold text-accent">
                {badge}
              </span>
            )}
          </span>
          <span className="mt-0.5 block text-[0.8125rem] leading-relaxed text-ink-2">{description}</span>
        </span>
        <span
          className={cn(
            "mt-0.5 grid size-5 shrink-0 place-items-center rounded-full border transition-colors",
            selected ? "border-accent bg-accent text-accent-ink" : "border-line-strong bg-surface",
          )}
        >
          {saving ? (
            <Spinner className="size-3 text-accent-ink" />
          ) : (
            <Check className={cn("size-3", selected ? "opacity-100" : "opacity-0")} strokeWidth={3.5} aria-hidden />
          )}
        </span>
      </RadioGroup.Item>

      {selected && children && <div className="border-t border-line/80 px-4 pt-3 pb-4">{children}</div>}
    </div>
  );
}

/** Shared Notes & To-Do manager picker used in initial Setup and in Settings. */
export function NotesPreference() {
  const t = useT();
  const saved = useApp((s) => s.settings.notes);
  const folders = useApp((s) => s.folders);
  const notion = useApp((s) => s.connections.find((c) => c.app === "notion"));
  const composioLive = useApp((s) => Boolean(s.runtime?.composioConnected));
  const [selected, setSelected] = useState<NotesProvider>(saved?.provider ?? "builtin");
  const [rootPath, setRootPath] = useState<string>(saved?.path ?? "");
  const [workspace, setWorkspace] = useState<WorkspaceStatus | null>(null);
  const savedFolders = useRef<typeof folders | null>(null);
  const obsidianPath = saved?.provider === "obsidian" ? saved.path : undefined;
  const [saving, setSaving] = useState<NotesProvider | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pickingVault, setPickingVault] = useState(false);

  useEffect(() => {
    if (saved?.provider) setSelected(saved.provider);
    if (saved?.path) setRootPath(saved.path);
  }, [saved?.provider, saved?.path]);

  useEffect(() => {
    // The config response already checked the vault for this exact folder snapshot.
    // A second GET can overwrite its result before the user sees it.
    if (savedFolders.current === folders) {
      savedFolders.current = null;
      return;
    }
    let alive = true;
    void api
      .getNotes()
      .then((res) => {
        if (!alive) return;
        setRootPath(res.workspace.rootPath);
        setWorkspace(res.workspace);
        setError(null);
      })
      .catch((err) => {
        if (!alive || !obsidianPath) return;
        setWorkspace({
          provider: "obsidian",
          rootPath: obsidianPath,
          vaultIssue: "unavailable",
          error: err instanceof Error ? err.message : undefined,
        });
      });
    return () => {
      alive = false;
    };
  }, [saved?.provider, saved?.path, obsidianPath, folders]);

  const savePreference = async (provider: NotesProvider, path?: string) => {
    setSaving(provider);
    setError(null);
    try {
      const res = await api.saveNotesConfig({ provider, path });
      savedFolders.current = res.folders;
      useApp.getState().set({
        settings: res.settings,
        folders: res.folders,
        memories: res.memories,
      });
      setSelected(res.config.provider);
      setRootPath(res.workspace.rootPath);
      setWorkspace(res.workspace);
      if (res.workspace.vaultIssue === "unavailable") setError(t("notes.vaultReconnectFailed"));
      else if (!res.workspace.vaultIssue) useApp.getState().toast(t("notes.pref.savedToast"), "ok");
    } catch (err) {
      setError(err instanceof Error ? err.message : t("notes.pref.saveError"));
    } finally {
      setSaving(null);
    }
  };

  const selectBuiltIn = () => {
    setSelected("builtin");
    if (saved?.provider !== "builtin") void savePreference("builtin");
  };

  const selectObsidian = () => {
    setSelected("obsidian");
    setError(null);
    if (saved?.provider === "obsidian" && saved.path) return;
  };

  const selectNotion = () => {
    setSelected("notion");
    if (saved?.provider !== "notion") void savePreference("notion");
  };

  const obsidianGrant = obsidianPath ? folders.find((f) => f.path === obsidianPath) : undefined;
  const checkedVault = workspace?.provider === "obsidian" && workspace.rootPath === obsidianPath ? workspace : null;
  const vaultError = error || checkedVault?.error || (checkedVault?.vaultIssue
    ? t(vaultIssueHints[checkedVault.vaultIssue])
    : null);
  const updateVaultPermission = async (mode: FolderPermissionMode) => {
    if (!obsidianGrant) return;
    const next = await attempt(() => api.patchFolder(obsidianGrant.id, folderPermissionPatch(mode)));
    if (next) useApp.getState().set({ folders: next });
  };
  const notionReady = notion?.state === "ready";
  const notionAccounts = notion ? activeAccountsOf(notion) : [];
  const notionSubtitle = notionReady
    ? notionAccounts.length > 0
      ? notionAccounts.map(displayAccount).join(", ")
      : (notion?.account ?? t("connections.connected"))
    : t("notes.pref.notionConnectHint");

  const handleProviderChange = (value: string) => {
    if (value === "builtin") selectBuiltIn();
    else if (value === "obsidian") selectObsidian();
    else if (value === "notion") selectNotion();
  };

  return (
    <div className="space-y-3">
      <RadioGroup.Root value={selected} onValueChange={handleProviderChange} aria-label={t("notes.pref.groupAria")} className="space-y-3">
      <OptionCard
        value="builtin"
        selected={selected === "builtin"}
        saving={saving === "builtin"}
        icon={
          <span className="grid size-10 place-items-center rounded-xl bg-[#2a7a4c] text-white" aria-hidden>
            <NotebookPen className="size-5" />
          </span>
        }
        title={t("notes.pref.builtinTitle")}
        badge={t("notes.pref.builtinBadge")}
        description={t("notes.pref.builtinDesc")}
      >
        <div className="rounded-xl bg-sunken px-3.5 py-2.5 text-[0.8125rem] text-ink-2">
          <p className="font-medium text-ink">{t("notes.pref.folderLabel")}</p>
          <p className="mt-0.5 truncate font-mono text-xs text-ink-3" title={rootPath}>
            {rootPath || t("notes.pref.defaultFolderFallback")}
          </p>
          <p className="mt-1.5 text-xs text-ink-3">{t("notes.pref.builtinDetail")}</p>
        </div>
      </OptionCard>

      <OptionCard
        value="obsidian"
        selected={selected === "obsidian"}
        saving={saving === "obsidian"}
        icon={
          <span className="grid size-10 place-items-center rounded-xl bg-[#6c3df4] text-sm font-bold text-white" aria-hidden>
            Ob
          </span>
        }
        title={t("notes.pref.obsidianTitle")}
        description={t("notes.pref.obsidianDesc")}
      >
        <div className="space-y-3">
          {obsidianPath ? (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-sunken px-3.5 py-2.5">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-[0.8125rem] font-medium text-ink">{t("notes.pref.vaultFolderLabel")}</p>
                  {checkedVault && (checkedVault.vaultIssue
                    ? <StatusPill tone="warn">{t(checkedVault.vaultIssue === "permission" ? "notes.vaultPermission" : "notes.vaultUnavailable")}</StatusPill>
                    : <StatusPill tone="ok">{t("notes.pref.vaultReady")}</StatusPill>)}
                </div>
                <p className="mt-0.5 font-mono text-xs text-ink-3 [overflow-wrap:anywhere]">
                  {obsidianPath}
                </p>
              </div>
              {checkedVault?.vaultIssue && (
                <Button
                  size="sm"
                  variant="primary"
                  disabled={saving !== null}
                  loading={saving === "obsidian"}
                  aria-busy={saving === "obsidian"}
                  onClick={() => void savePreference("obsidian", obsidianPath)}
                >
                  {t("notes.reconnectVault")}
                </Button>
              )}
              <Button size="sm" disabled={saving !== null} icon={<FolderOpen className="size-3.5" />} onClick={() => setPickingVault(true)}>
                {t("notes.pref.changeVault")}
              </Button>
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-sunken px-3.5 py-3">
              <p className="min-w-0 flex-1 text-[0.8125rem] text-ink-2">{t("notes.pref.pickVaultHint")}</p>
              <Button variant="primary" size="sm" icon={<FolderOpen className="size-3.5" />} onClick={() => setPickingVault(true)}>
                {t("notes.pref.pickVaultBtn")}
              </Button>
            </div>
          )}
          {!saving && vaultError && (
            <Notice tone="bad" icon={<TriangleAlert className="size-4" />} className="[overflow-wrap:anywhere]">
              {vaultError}
            </Notice>
          )}
          {obsidianGrant && !obsidianGrant.requiresReauthorization && (
            <div className="rounded-xl bg-sunken px-3.5 py-3">
              <FolderPermission
                label={t("notes.pref.vaultAccessLabel")}
                value={obsidianGrant.mode === "read" ? "read" : obsidianGrant.writePolicy}
                onChange={(mode) => void updateVaultPermission(mode)}
              />
            </div>
          )}
        </div>
      </OptionCard>

      <OptionCard
        value="notion"
        selected={selected === "notion"}
        saving={saving === "notion"}
        icon={<AppIcon app="notion" size="md" />}
        title={t("notes.pref.notionTitle")}
        description={t("notes.pref.notionDesc")}
      >
        <div className="space-y-3">
          {!composioLive && <ComposioAccount compact />}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-sunken px-3.5 py-2.5">
            <div className="min-w-0 flex-1">
              <p className="text-[0.8125rem] font-medium text-ink">{notion?.name ?? "Notion"}</p>
              <p className="mt-0.5 truncate text-xs text-ink-3">{notionSubtitle}</p>
            </div>
            {notionReady ? (
              <StatusPill tone="ok">{t("connections.connected")}</StatusPill>
            ) : (
              <Button
                variant="primary"
                size="sm"
                onClick={() => useApp.getState().set({ connectApp: "notion", connectAddAnother: false })}
              >
                {notion?.state === "disabled"
                  ? t("common.turnOn")
                  : notion?.state === "needs-attention"
                    ? t("connections.reconnect")
                    : t("connections.connect")}
              </Button>
            )}
          </div>
        </div>
      </OptionCard>
      </RadioGroup.Root>

      {selected !== "obsidian" && error && (
        <Notice tone="bad" icon={<TriangleAlert className="size-4" />}>
          {error}
        </Notice>
      )}

      <Notice tone="neutral" icon={<Brain className="size-4 text-accent" />}>
        {t("notes.pref.memoryHint")}
      </Notice>

      <FolderPicker
        open={pickingVault}
        onClose={() => setPickingVault(false)}
        initialPath={obsidianPath}
        title={t("notes.pref.pickVaultTitle")}
        description={t("notes.pref.pickVaultDesc")}
        confirmLabel={t("notes.pref.useThisVault")}
        onSelectPath={async (path) => {
          await savePreference("obsidian", path);
        }}
      />
    </div>
  );
}
