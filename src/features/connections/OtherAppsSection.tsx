import { displayOtherAppName } from "@shared/format";
import { DISCLOSURE_POLICIES, type ComposioAppLookupResult, type DisclosurePolicy, type OtherApp, type OtherAppStatusResult } from "@shared/types";
import { ChevronDown, ExternalLink, Plus, RefreshCw, Search, Trash2, TriangleAlert } from "lucide-react";
import { useId, useRef, useState } from "react";
import { Button, Card, LinkButton, Menu, MenuItem, MenuSeparator, Modal, Notice, SectionTitle, Spinner, StatusPill, TextInput } from "@/design/ui";
import { api } from "@/lib/api";
import { shortDate } from "@/lib/format";
import { useLocale, useT } from "@/lib/i18n";
import { attempt, useApp } from "@/lib/store";
import { useFocusReload } from "@/lib/useFocusReload";
import { openConnect } from "./ConnectionDetailsModal";
import { mergeOtherAppStatuses } from "./otherAppStatusCache";
import { otherAppAccessLabel, otherAppAccessOptions } from "./shared";

export function isOtherAppEnabled(app: OtherApp): boolean {
  return app.access !== "off";
}

export function sortOtherAppsForDisplay(list: readonly OtherApp[]): OtherApp[] {
  return [...list].sort((a, b) => {
    const aEnabled = isOtherAppEnabled(a) ? 0 : 1;
    const bEnabled = isOtherAppEnabled(b) ? 0 : 1;
    return aEnabled - bEnabled || a.name.localeCompare(b.name);
  });
}

export function OtherAppsSection({ visibleApps, discovery }: { visibleApps: OtherApp[]; discovery: boolean }) {
  const t = useT();
  const locale = useLocale();
  const apps = useApp((s) => s.otherApps);
  const otherAppStatuses = useApp((s) => s.otherAppStatuses ?? {});
  const connections = useApp((s) => s.connections);
  const live = useApp((s) => Boolean(s.runtime?.composioConnected));
  const [name, setName] = useState("");
  const [manualAccess, setManualAccess] = useState<OtherApp["access"]>("ask");
  const [manualAccessTouched, setManualAccessTouched] = useState(false);
  const [showManual, setShowManual] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [refreshingStatuses, setRefreshingStatuses] = useState(false);
  const [checkedOnce, setCheckedOnce] = useState(false);
  const [searchResult, setSearchResult] = useState<ComposioAppLookupResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [removingApp, setRemovingApp] = useState<OtherApp | null>(null);
  const [removingBusy, setRemovingBusy] = useState(false);
  const lastRefreshAtRef = useRef(0);
  const inputId = useId();
  const accessId = useId();
  const searchId = useId();
  const sorted = sortOtherAppsForDisplay(visibleApps);
  // Filtering the local list must not initiate more provider status requests.
  const checkableOtherAppIds = live
    ? apps.filter((a) => a.access !== "off" && a.id !== "composio_search").map((a) => a.id)
    : [];
  const checkableKey = checkableOtherAppIds.join(",");

  const refreshSavedStatuses = async (isActive?: () => boolean, opts?: { force?: boolean }) => {
    if (!checkableOtherAppIds.length) return;
    const now = Date.now();
    if (!opts?.force && now - lastRefreshAtRef.current < 5_000) return;
    lastRefreshAtRef.current = now;
    setRefreshingStatuses(true);
    try {
      const updates: Record<string, OtherAppStatusResult> = {};
      if (checkableOtherAppIds.length === 1) {
        const singleId = checkableOtherAppIds[0];
        const res = await api.checkOtherAppStatus(singleId, { readOnly: true }).catch(() => undefined);
        if (res && res.status !== "unknown") updates[singleId] = res;
      } else {
        const batch = await api.checkOtherAppStatuses(checkableOtherAppIds, { readOnly: true }).catch(() => undefined);
        if (batch) {
          for (const [appId, res] of Object.entries(batch)) {
            if (res && res.status !== "unknown") updates[appId] = res;
          }
        }
      }
      if (!isActive || isActive()) mergeOtherAppStatuses(updates);
    } finally {
      if (!isActive || isActive()) {
        setRefreshingStatuses(false);
        setCheckedOnce(true);
      }
    }
  };

  useFocusReload(
    (isActive, isInitial) => {
      if (checkableOtherAppIds.length) void refreshSavedStatuses(isActive, { force: isInitial });
    },
    [live, checkableKey],
  );

  const searchComposio = async () => {
    const query = searchQuery.trim();
    if (!query || searching) return;
    setSearching(true);
    const res = await attempt(() => api.lookupOtherApps(query));
    setSearching(false);
    if (res) {
      setSearchResult(res);
      const updates: Record<string, OtherAppStatusResult> = {};
      for (const item of [...res.matches, ...(res.related ?? [])]) {
        if (!item.builtInApp && item.connected !== undefined) {
          updates[item.id] = {
            id: item.id,
            connected: item.connected,
            status: item.connected ? "active" : "inactive",
          };
        }
      }
      mergeOtherAppStatuses(updates);
    }
  };

  const manualId = name.trim().toLowerCase();
  const existing = apps.find(app => app.id === manualId);
  const manualOptions = otherAppAccessOptions(manualId, existing?.access);
  const effectiveManualAccess = existing && !manualAccessTouched ? existing.access
    : manualOptions.some(option => option.value === manualAccess) ? manualAccess : "ask";

  const add = async () => {
    const id = name.trim();
    if (!id) return;
    setBusy(true);
    const level = existing && !manualAccessTouched ? undefined : effectiveManualAccess;
    const next = await attempt(() => api.setOtherApp(id, level, level === "off" ? "ask" : undefined));
    setBusy(false);
    if (next) {
      useApp.getState().set({ otherApps: next });
      setName("");
      setManualAccess("ask");
      setManualAccessTouched(false);
    }
  };
  const change = async (app: OtherApp, access: OtherApp["access"]) => {
    const next = await attempt(() => api.setOtherApp(app.id, access, access === "off" ? "ask" : undefined));
    if (next) useApp.getState().set({ otherApps: next });
  };
  const changeDisclosure = async (app: OtherApp, disclosurePolicy: DisclosurePolicy) => {
    const next = await attempt(() => api.setOtherApp(app.id, undefined, disclosurePolicy));
    if (next) useApp.getState().set({ otherApps: next });
  };
  const confirmRemove = async () => {
    const target = removingApp;
    if (!target) return;
    setRemovingBusy(true);
    const next = await attempt(() => api.removeOtherApp(target.id));
    setRemovingBusy(false);
    if (next) {
      const state = useApp.getState();
      const nextStatuses = { ...state.otherAppStatuses };
      delete nextStatuses[target.id];
      const clearSetup = state.setupOtherApp?.id === target.id;
      state.set({
        otherApps: next,
        otherAppStatuses: nextStatuses,
        ...(clearSetup ? { setupOtherApp: null } : {}),
      });
      state.toast(t("connections.otherApps.removedToast", { name: displayOtherAppName(target) }));
      setRemovingApp(null);
    }
  };

  const manualForm = (
    <form
      className="flex flex-wrap items-end gap-2 px-4 py-3.5 sm:px-5"
      onSubmit={(e) => {
        e.preventDefault();
        void add();
      }}
    >
      <div className="min-w-0 flex-1 basis-48">
        <label htmlFor={inputId} className="mb-1.5 block text-[0.8125rem] text-ink-3">
          {t("connections.otherApps.addLabel")}
        </label>
        <TextInput
          id={inputId}
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={t("connections.otherApps.addPlaceholder")}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          maxLength={40}
        />
      </div>
      <div className="min-w-32">
        <label htmlFor={accessId} className="mb-1.5 block text-[0.8125rem] text-ink-3">
          {t("connections.otherApps.accessSelectLabel")}
        </label>
        <select
          id={accessId}
          aria-label={t("connections.otherApps.accessSelectLabel")}
          value={effectiveManualAccess}
          onChange={(e) => {
            setManualAccess(e.target.value as OtherApp["access"]);
            setManualAccessTouched(true);
          }}
          className="h-10 w-full rounded-xl border border-line-strong bg-surface px-3 text-sm text-ink outline-none focus:border-accent"
        >
          {manualOptions.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      </div>
      <Button type="submit" loading={busy} disabled={!name.trim()} icon={<Plus className="size-4" aria-hidden />}>
        {t("common.add")}
      </Button>
      {!live && <p className="w-full text-xs text-ink-3">{t("connections.otherApps.signInToSearch")}</p>}
    </form>
  );

  if (!discovery && !sorted.length) return null;
  return (
    <section>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1 basis-52">
          <SectionTitle hint={discovery ? t("connections.otherApps.hint") : undefined}>{t("connections.otherApps.title")}</SectionTitle>
        </div>
        {checkableOtherAppIds.length > 0 && (
          <Button
            size="sm"
            variant="ghost"
            loading={refreshingStatuses}
            icon={<RefreshCw className="size-3.5" aria-hidden />}
            onClick={() => void refreshSavedStatuses(undefined, { force: true })}
          >
            {t("connections.otherApps.refreshStatus")}
          </Button>
        )}
      </div>
      <Card className="divide-y divide-line">
        {sorted.length === 0 && <p className="px-4 py-4 text-sm text-ink-3 sm:px-5">{t("connections.otherApps.empty")}</p>}
        {sorted.map((app) => {
          const rowName = displayOtherAppName(app);
          const checkable = live && app.access !== "off" && app.id !== "composio_search";
          const appStatus = checkable ? otherAppStatuses[app.id] : undefined;
          const rowLevels = otherAppAccessOptions(app.id, app.access);
          const blocked = app.access === "off" || (app.access === "read" && app.id !== "composio_search");
          const statusValue = appStatus?.status;
          const accountCount = appStatus?.accountCount;
          const statusPill = checkable
            ? statusValue === "active"
              ? (
                <StatusPill tone="ok">
                  {(accountCount ?? 0) > 1
                    ? t("connections.otherApps.composioConnectedAccounts", { count: accountCount! })
                    : t("connections.otherApps.composioConnected")}
                </StatusPill>
              )
              : statusValue === "needs-attention"
                ? <StatusPill tone="warn">{t("connections.state.needsAttention")}</StatusPill>
                : statusValue === "inactive"
                  ? <StatusPill tone="neutral">{t("connections.otherApps.composioNotConnected")}</StatusPill>
                  : refreshingStatuses
                    ? (
                      <StatusPill tone="neutral" dot={false}>
                        <Spinner className="size-3" />
                        <span>{t("connections.otherApps.checkingStatus")}</span>
                      </StatusPill>
                    )
                    : checkedOnce
                      ? <StatusPill tone="neutral">{t("connections.otherApps.statusUnknown")}</StatusPill>
                      : null
            : null;
          return (
            <div key={app.id} className="space-y-2.5 px-4 py-3 sm:px-5">
              <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                <div className="min-w-0 flex-1 basis-40">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="truncate text-[0.9375rem] font-medium text-ink">{rowName}</p>
                    {rowName.toLowerCase() !== app.id && (
                      <span className="rounded-md bg-sunken px-1.5 py-0.5 font-mono text-[0.6875rem] text-ink-3 [overflow-wrap:anywhere]">{app.id}</span>
                    )}
                    {statusPill}
                  </div>
                  <p className="text-[0.8125rem] text-ink-3">
                    {[
                      app.access === "off" ? t("connections.otherApps.turnedOff") : t("connections.otherApps.addedDate", { date: shortDate(app.seenAt, locale) }),
                      app.disclosurePolicy === "trust" ? t(blocked ? "disclosure.inactiveTrust" : "disclosure.sensitiveTrustedBadge") : null,
                    ].filter(Boolean).join(" · ")}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {checkable && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => useApp.getState().set({
                        setupOtherApp: { id: app.id, name: rowName, ...(statusValue === "active" ? { connected: true } : {}) },
                      })}
                    >
                      {t("connections.otherApps.manage")}
                    </Button>
                  )}
                  <Menu
                    align="end"
                    trigger={
                      <button
                        type="button"
                        aria-label={t("connections.otherApps.changeAria", { name: rowName, access: otherAppAccessLabel(app.id, app.access) })}
                        className="inline-flex h-10 items-center gap-1.5 rounded-xl border border-line-strong bg-surface px-3 text-sm font-medium text-ink transition-colors hover:border-ink-3"
                      >
                        {otherAppAccessLabel(app.id, app.access)}
                        <ChevronDown className="size-4 text-ink-3" aria-hidden />
                      </button>
                    }
                  >
                    {rowLevels.map((level) => (
                      <MenuItem key={level.value} checked={app.access === level.value} hint={level.hint} onSelect={() => void change(app, level.value)}>
                        {level.label}
                      </MenuItem>
                    ))}
                    {(!blocked || app.disclosurePolicy === "trust") && <MenuSeparator />}
                    {DISCLOSURE_POLICIES.filter(policy =>
                      !blocked || (app.disclosurePolicy === "trust" && policy === "ask")
                    ).map((policy) => (
                      <MenuItem
                        key={policy}
                        checked={(app.disclosurePolicy ?? "ask") === policy}
                        hint={t(`disclosure.sensitive.${policy}Hint`)}
                        onSelect={() => void changeDisclosure(app, policy)}
                      >
                        {`${t("disclosure.sensitiveCheck")}: ${t(`disclosure.sensitive.${policy}`)}`}
                      </MenuItem>
                    ))}
                    <MenuSeparator />
                    <MenuItem danger icon={<Trash2 className="size-4" aria-hidden />} onSelect={() => setRemovingApp(app)}>
                      {t("connections.otherApps.remove")}
                    </MenuItem>
                  </Menu>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="text-ink-2 hover:bg-bad-soft hover:text-bad"
                    icon={<Trash2 className="size-3.5" aria-hidden />}
                    aria-label={t("connections.otherApps.removeAria", { name: rowName })}
                    onClick={() => setRemovingApp(app)}
                  >
                    {t("common.remove")}
                  </Button>
                </div>
              </div>
              {app.id !== "composio_search" && app.access === "read" && (
                <Notice tone="warn" className="w-full" icon={<TriangleAlert className="size-4" aria-hidden />}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span>{t("connections.otherApps.readOnlyBlocksHint", { name: rowName })}</span>
                    <Button size="sm" variant="secondary" onClick={() => void change(app, "ask")}>
                      {t("connections.otherApps.switchToAsk")}
                    </Button>
                  </div>
                </Notice>
              )}
              {checkable && statusValue === "active" && ((accountCount ?? 0) > 1 || (appStatus?.accounts?.length ?? 0) > 1) && (
                <Notice tone="warn" className="w-full" icon={<TriangleAlert className="size-4" aria-hidden />} title={t("connections.otherApps.duplicateTitle")}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                      {appStatus?.accounts?.length
                        ? t("connections.otherApps.duplicateBodyNamed", {
                            name: rowName,
                            count: accountCount ?? appStatus.accounts.length,
                            accounts: appStatus.accounts.join(", "),
                          })
                        : t("connections.otherApps.duplicateBodyCount", {
                            name: rowName,
                            count: accountCount ?? 2,
                          })}
                    </span>
                    <LinkButton href="https://connect.composio.dev" target="_blank" rel="noreferrer noopener" size="sm" variant="secondary">
                      <ExternalLink className="size-3.5" aria-hidden />
                      {t("connections.otherApps.manageDuplicates")}
                    </LinkButton>
                  </div>
                </Notice>
              )}
            </div>
          );
        })}
        {discovery && (live ? (
          <div className="space-y-3 px-4 py-3.5 sm:px-5">
            <form
              className="flex flex-wrap items-end gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                void searchComposio();
              }}
            >
              <div className="min-w-0 flex-1 basis-52">
                <label htmlFor={searchId} className="mb-1.5 block text-[0.8125rem] text-ink-3">
                  {t("connections.otherApps.searchLabel")}
                </label>
                <TextInput
                  id={searchId}
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder={t("connections.otherApps.searchPlaceholder")}
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={40}
                />
              </div>
              <Button type="submit" loading={searching} disabled={!searchQuery.trim()} icon={<Search className="size-4" aria-hidden />}>
                {searching ? t("connections.otherApps.searching") : t("connections.otherApps.searchButton")}
              </Button>
            </form>

            {searchResult && (
              <div className="space-y-2 rounded-xl border border-line bg-sunken/45 p-3">
                {searchResult.matches.length > 0 ? (
                  <div className="divide-y divide-line">
                    {searchResult.matches.map((cand) => {
                      const builtInConn = cand.builtInApp ? connections.find((c) => c.app === cand.builtInApp) : undefined;
                      const savedEntry = !cand.builtInApp ? apps.find((a) => a.id === cand.id) : undefined;
                      const liveStatus = !cand.builtInApp ? otherAppStatuses[cand.id] : undefined;
                      const isConnected = liveStatus?.status === "active"
                        ? true
                        : liveStatus?.status === "inactive" || liveStatus?.status === "needs-attention"
                          ? false
                          : cand.connected;
                      const matchAccountCount = liveStatus?.accountCount ?? 0;
                      return (
                        <div key={cand.id} className="flex flex-wrap items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0">
                          <div className="min-w-0 flex-1 basis-48">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-medium text-ink">{cand.name}</span>
                              <span className="rounded-md bg-surface px-1.5 py-0.5 font-mono text-[0.6875rem] text-ink-3">{cand.id}</span>
                              {isConnected !== undefined && (
                                <StatusPill tone={isConnected ? "ok" : "neutral"}>
                                  {isConnected
                                    ? matchAccountCount > 1
                                      ? t("connections.otherApps.composioConnectedAccounts", { count: matchAccountCount })
                                      : t("connections.otherApps.composioConnected")
                                    : t("connections.otherApps.composioNotConnected")}
                                </StatusPill>
                              )}
                            </div>
                            <p className="mt-0.5 text-xs text-ink-3">
                              {cand.builtInApp
                                ? t("connections.otherApps.builtInMatch")
                                : [
                                    cand.toolCount ? t("connections.otherApps.toolCount", { count: cand.toolCount }) : null,
                                    savedEntry ? otherAppAccessLabel(savedEntry.id, savedEntry.access) : null,
                                  ].filter(Boolean).join(" · ")}
                            </p>
                          </div>
                          {cand.builtInApp && builtInConn ? (
                            <Button
                              size="sm"
                              variant={builtInConn.state === "ready" ? "secondary" : "primary"}
                              onClick={() => openConnect(builtInConn.app, builtInConn.state === "ready")}
                            >
                              {builtInConn.state === "ready" ? t("connections.addAccount") : t("connections.connect")}
                            </Button>
                          ) : (
                            <Button
                              size="sm"
                              variant="primary"
                              onClick={() => useApp.getState().set({ setupOtherApp: { id: cand.id, name: cand.name, connected: isConnected } })}
                            >
                              {savedEntry
                                ? t("connections.otherApps.manage")
                                : isConnected
                                  ? t("connections.otherApps.configure")
                                  : t("connections.otherApps.setupAndConnect")}
                            </Button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <p className="text-sm text-ink-2">{t("connections.otherApps.noMatch", { query: searchResult.query })}</p>
                )}

                {searchResult.related && searchResult.related.length > 0 && (
                  <div className="border-t border-line pt-2.5">
                    <p className="mb-1.5 text-xs font-medium text-ink-3">{t("connections.otherApps.relatedTitle")}</p>
                    <div className="flex flex-wrap gap-1.5">
                      {searchResult.related.map((rel) => {
                        const relLive = otherAppStatuses[rel.id];
                        const relConnected =
                          relLive?.status === "active"
                            ? true
                            : relLive?.status === "inactive" || relLive?.status === "needs-attention"
                              ? false
                              : rel.connected;
                        return (
                          <button
                            key={rel.id}
                            type="button"
                            onClick={() => useApp.getState().set({ setupOtherApp: { id: rel.id, name: rel.name, connected: relConnected } })}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-line-strong bg-surface px-2.5 py-1 text-xs font-medium text-ink hover:border-accent"
                          >
                            <span>{rel.name}</span>
                            <span className="font-mono text-[0.6875rem] text-ink-3">{rel.id}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}

            <div>
              <button
                type="button"
                onClick={() => setShowManual((v) => !v)}
                className="text-xs font-medium text-ink-3 underline underline-offset-2 hover:text-ink"
              >
                {t("connections.otherApps.manualToggle")}
              </button>
              {showManual && <div className="-mx-4 mt-1 border-t border-line sm:-mx-5">{manualForm}</div>}
            </div>
          </div>
        ) : (
          manualForm
        ))}
      </Card>

      <Modal
        open={removingApp !== null}
        onOpenChange={(open) => {
          if (!open && !removingBusy) setRemovingApp(null);
        }}
        size="sm"
        title={removingApp ? t("connections.otherApps.removeConfirmTitle", { name: displayOtherAppName(removingApp) }) : ""}
        footer={
          <>
            <Button variant="ghost" disabled={removingBusy} onClick={() => setRemovingApp(null)}>
              {t("common.cancel")}
            </Button>
            <Button variant="danger" loading={removingBusy} icon={<Trash2 className="size-4" aria-hidden />} onClick={() => void confirmRemove()}>
              {t("common.remove")}
            </Button>
          </>
        }
      >
        {removingApp && (() => {
          const targetName = displayOtherAppName(removingApp);
          return (
            <div className="space-y-3">
              <p className="text-sm text-ink-2">{t("connections.otherApps.removeConfirmBody", { name: targetName })}</p>
              {removingApp.id !== "composio_search" && (
                <>
                  <p className="text-sm text-ink-3">{t("connections.otherApps.removeConfirmComposioNote", { name: targetName })}</p>
                  <LinkButton href="https://connect.composio.dev" target="_blank" rel="noreferrer noopener" variant="secondary" size="sm">
                    <ExternalLink className="size-3.5" aria-hidden />
                    {t("connections.manageInComposio")}
                  </LinkButton>
                </>
              )}
            </div>
          );
        })()}
      </Modal>
    </section>
  );
}
