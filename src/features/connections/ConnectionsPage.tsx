import { type AppId, type Connection } from "@shared/types";
import { ChevronRight, Plus, RefreshCw, ShieldCheck, TriangleAlert } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { AppIcon } from "@/design/icons";
import { Button, Card, Notice, Page, SectionTitle, Switch } from "@/design/ui";
import { api, apiRequest, type ReadGrantsResponse } from "@/lib/api";
import { relativeTimeMidSentence } from "@/lib/format";
import { useLocale, useT } from "@/lib/i18n";
import { STORAGE_KEYS } from "@/lib/storage";
import { attempt, useApp } from "@/lib/store";
import { useFocusReload } from "@/lib/useFocusReload";
import { BuiltInConnectors } from "./BuiltInConnectors";
import { ComposioAccount } from "./ComposioAccount";
import { consentControlId } from "./consentControls";
import { applyConnection, ConnectionDetailsModal, openConnect } from "./ConnectionDetailsModal";
import { ModelContextPermissions } from "./ModelContextPermissions";
import { isOtherAppEnabled, OtherAppsSection, sortOtherAppsForDisplay } from "./OtherAppsSection";
import { ScheduledAccessCard } from "./ScheduledAccessCard";
import { accessLabel, activeAccountsOf, ConnectionPill, displayAccount, UnavailableAccounts, unavailableHostedAccounts } from "./shared";

export { isOtherAppEnabled, sortOtherAppsForDisplay };

export function ConnectionsPage() {
  const t = useT();
  const [params, setParams] = useSearchParams();
  const connections = useApp((s) => s.connections);

  const returnedFrom = params.get("connected");
  const returnedStatus = params.get("status");
  const requestedOtherApp = params.get("otherApp");
  useEffect(() => {
    if (!requestedOtherApp) return;
    const cleanId = requestedOtherApp.trim().toLowerCase();
    if (/^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/.test(cleanId)) {
      const saved = useApp.getState().otherApps.find((a) => a.id === cleanId);
      useApp.getState().set({
        setupOtherApp: { id: cleanId, ...(saved ? { name: saved.name } : {}) },
      });
    }
    setParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.delete("otherApp");
        return next;
      },
      { replace: true },
    );
  }, [requestedOtherApp, setParams]);
  useEffect(() => {
    if (!returnedFrom) return;
    let cancelled = false;
    const clearParams = () =>
      setParams(
        (current) => {
          const next = new URLSearchParams(current);
          for (const key of ["connected", "status", "connected_account_id"]) next.delete(key);
          return next;
        },
        { replace: true },
      );
    // Gate `?connected=` forced sync on a single-use nonce recorded when this tab started sign-in (`F260`).
    let expectedReturn = false;
    let repairing = false;
    try {
      const raw = sessionStorage.getItem(STORAGE_KEYS.connectPending);
      if (raw) {
        const parsed = JSON.parse(raw) as { app?: unknown; at?: unknown; repair?: unknown };
        if (parsed.app === returnedFrom && typeof parsed.at === "number" && Date.now() - parsed.at < 15 * 60_000) {
          expectedReturn = true;
          repairing = parsed.repair === true;
          sessionStorage.removeItem(STORAGE_KEYS.connectPending);
        }
      }
    } catch {
      // Treat unreadable sessionStorage as unverified.
    }
    if (!expectedReturn) {
      clearParams();
      return;
    }
    void (async () => {
      const synced = await attempt(() => api.syncConnections({
        force: true, app: returnedFrom as AppId, ...(repairing ? { repair: true } : {}),
      }), t("connections.checkError"));
      if (cancelled) return;
      if (synced) {
        useApp.getState().set({ connections: synced.connections });
        const conn = synced.connections.find((c) => c.app === returnedFrom);
        if (returnedStatus === "failed") useApp.getState().toast(t("connections.signInIncomplete"), "bad");
        else if (conn?.state === "ready" && !unavailableHostedAccounts(conn).length) {
          useApp.getState().toast(t("connections.connectedToast", { name: conn.name }), "ok");
        }
      }
      clearParams();
    })();
    return () => {
      cancelled = true;
    };
  }, [returnedFrom, returnedStatus, setParams, t]);

  return (
    <Page title={t("connections.title")} description={t("connections.description")}>
      <ConnectionList connections={connections} />
    </Page>
  );
}

function HealthChatPermissions() {
  const t = useT();
  const plugins = useApp((s) => s.plugins);
  const chats = useApp((s) => s.chats);
  type Grants = Record<"garmin" | "oura", { id: string; title: string }[]>;
  const [grants, setGrants] = useState<Grants>();
  const [busy, setBusy] = useState(false);
  useFocusReload((isActive) => {
    void attempt(() => apiRequest<Grants>("GET", "/connections/health/permissions"), t("connections.checkError"))
      .then((result) => {
        if (isActive() && result) setGrants(result);
      });
  }, [t, plugins, chats]);
  if (!grants || !(grants.garmin.length || grants.oura.length)) return null;
  const labelFor = (provider: keyof Grants) =>
    plugins.find((p) => p.id === provider)?.name ?? (provider === "garmin" ? "Garmin" : "Oura");
  const remove = async (provider: keyof Grants, id: string) => {
    setBusy(true);
    try {
      const result = await attempt(
        () => apiRequest("DELETE", "/connections/health/" + provider + "/permissions/" + encodeURIComponent(id)),
        t("connections.checkError"),
      );
      if (result) setGrants((current) => current && { ...current, [provider]: current[provider].filter((chat) => chat.id !== id) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card className="space-y-3 p-4" data-consent-control={consentControlId("health-chat")}>
      <h2 className="font-semibold">{t("connections.healthChats")}</h2>
      {(["garmin", "oura"] as const).map((provider) =>
        grants[provider].map((chat) => (
          <div key={provider + chat.id} className="flex flex-wrap items-center justify-between gap-2">
            <span className="min-w-0 break-words">
              {labelFor(provider)} · {chat.title}
            </span>
            <Button disabled={busy} onClick={() => void remove(provider, chat.id)}>
              {t("connections.revokeHealth")}
            </Button>
          </div>
        )),
      )}
    </Card>
  );
}

function ChatReadPermissions() {
  const t = useT();
  const connections = useApp((s) => s.connections);
  const otherApps = useApp((s) => s.otherApps);
  const setupOtherApp = useApp((s) => s.setupOtherApp);
  const chats = useApp((s) => s.chats);
  const [grants, setGrants] = useState<ReadGrantsResponse>();
  const [busy, setBusy] = useState(false);
  useFocusReload((isActive) => {
    void attempt(() => api.listChatGrants(), t("connections.checkError"))
      .then((result) => {
        if (isActive() && result) setGrants(result);
      });
  }, [t, connections, otherApps, setupOtherApp, chats]);
  if (!grants || !(grants.connectorReads.length || grants.desktopReads.length || grants.desktopFullControl?.length || grants.otherAppGrants?.length)) return null;
  const removeConnector = async (chatId: string, grantKey: string) => {
    setBusy(true);
    try {
      const res = await attempt(() => api.revokeChatGrant({ kind: "connector", chatId, grantKey }), t("connections.checkError"));
      if (res) {
        setGrants((cur) => cur && { ...cur, connectorReads: cur.connectorReads.filter((g) => !(g.chatId === chatId && g.grantKey === grantKey)) });
      }
    } finally {
      setBusy(false);
    }
  };
  const removeDesktop = async (chatId: string, target: string) => {
    setBusy(true);
    try {
      const res = await attempt(() => api.revokeChatGrant({ kind: "desktop", chatId, target }), t("connections.checkError"));
      if (res) {
        setGrants((cur) => cur && { ...cur, desktopReads: cur.desktopReads.filter((g) => !(g.chatId === chatId && g.target === target)) });
      }
    } finally {
      setBusy(false);
    }
  };
  const removeDesktopFullControl = async (chatId: string) => {
    setBusy(true);
    try {
      const res = await attempt(() => api.revokeChatGrant({ kind: "desktop-full-control", chatId }), t("connections.checkError"));
      if (res) {
        setGrants((cur) => cur && { ...cur, desktopFullControl: (cur.desktopFullControl ?? []).filter((g) => g.chatId !== chatId) });
      }
    } finally {
      setBusy(false);
    }
  };
  const removeOtherApp = async (chatId: string, grantKey: string) => {
    setBusy(true);
    try {
      const res = await attempt(() => api.revokeChatGrant({ kind: "other-app", chatId, grantKey }), t("connections.checkError"));
      if (res) {
        setGrants(
          (cur) => cur && { ...cur, otherAppGrants: (cur.otherAppGrants ?? []).filter((g) => !(g.chatId === chatId && g.grantKey === grantKey)) },
        );
      }
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card className="space-y-3 p-4">
      <h2 className="font-semibold">{t("connections.chatReads")}</h2>
      {grants.connectorReads.map((g) => (
        <div
          key={`conn:${g.chatId}:${g.grantKey}`}
          className="flex flex-wrap items-center justify-between gap-2"
          data-consent-control={consentControlId("account-read-chat")}
        >
          <span className="min-w-0 break-words text-sm">
            {g.appName}
            {g.accountLabel ? ` (${g.accountLabel})` : ""} · {g.chatTitle}
          </span>
          <Button size="sm" disabled={busy} onClick={() => void removeConnector(g.chatId, g.grantKey)}>
            {t("connections.revokeHealth")}
          </Button>
        </div>
      ))}
      {grants.desktopReads.map((g) => (
        <div
          key={`desk:${g.chatId}:${g.target}`}
          className="flex flex-wrap items-center justify-between gap-2"
          data-consent-control={consentControlId("desktop-read-chat")}
        >
          <span className="min-w-0 break-words text-sm">
            {t("fastforward.desktopSource")} ({g.label || g.target}) · {g.chatTitle}
          </span>
          <Button size="sm" disabled={busy} onClick={() => void removeDesktop(g.chatId, g.target)}>
            {t("connections.revokeHealth")}
          </Button>
        </div>
      ))}
      {grants.desktopFullControl?.map((g) => (
        <div
          key={`deskfc:${g.chatId}`}
          className="flex flex-wrap items-center justify-between gap-2"
          data-consent-control={consentControlId("desktop-full-control-chat")}
        >
          <span className="min-w-0 break-words text-sm">
            {t("connections.desktopFullControl")}
            {g.destination ? ` (${g.destination})` : ""} · {g.chatTitle}
          </span>
          <Button size="sm" disabled={busy} onClick={() => void removeDesktopFullControl(g.chatId)}>
            {t("connections.revokeHealth")}
          </Button>
        </div>
      ))}
      {grants.otherAppGrants?.map((g) => (
        <div
          key={`other:${g.chatId}:${g.grantKey}`}
          className="flex flex-wrap items-center justify-between gap-2"
          data-consent-control={consentControlId("other-app-chat")}
        >
          <span className="min-w-0 break-words text-sm">
            {g.appName}
            {g.accountLabel ? ` (${g.accountLabel})` : ""} · {g.chatTitle}
          </span>
          <Button size="sm" disabled={busy} onClick={() => void removeOtherApp(g.chatId, g.grantKey)}>
            {t("connections.revokeHealth")}
          </Button>
        </div>
      ))}
    </Card>
  );
}

export function isConnectionEnabled(conn: Connection): boolean {
  return conn.state === "ready" && !conn.userDisabled;
}

export function sortConnectionsForDisplay(list: readonly Connection[]): Connection[] {
  return list
    .map((conn, index) => ({ conn, index }))
    .sort((a, b) => {
      const aEnabled = isConnectionEnabled(a.conn) ? 0 : 1;
      const bEnabled = isConnectionEnabled(b.conn) ? 0 : 1;
      return aEnabled - bEnabled || a.index - b.index;
    })
    .map(({ conn }) => conn);
}

function ConnectionList({ connections }: { connections: Connection[] }) {
  const t = useT();
  const [detailsApp, setDetailsApp] = useState<AppId | null>(null);
  const details = detailsApp ? connections.find((c) => c.app === detailsApp) : undefined;
  const live = useApp((s) => Boolean(s.runtime?.composioConnected));
  const directConnections = sortConnectionsForDisplay(connections.filter((c) => c.connector !== "composio"));
  const composioConnections = sortConnectionsForDisplay(connections.filter((c) => c.connector === "composio"));

  return (
    <div className="space-y-5">
      <BuiltInConnectors />
      <ModelContextPermissions />
      <HealthChatPermissions />
      <ChatReadPermissions />
      <ScheduledAccessCard />
      <Notice icon={<ShieldCheck className="size-4.5" aria-hidden />} title={t("connections.howTitle")}>
        {live ? t("connections.howLive") : t("connections.howSignedOut")}
      </Notice>

      <section className="space-y-4 rounded-2xl border border-line bg-sunken/35 p-4 sm:p-5">
        <SectionTitle hint={t("connections.composioGroupHint")}>{t("connections.composioGroupTitle")}</SectionTitle>
        <ComposioAccount />
        {composioConnections.length > 0 && (
          <Card className="divide-y divide-line">
            {composioConnections.map((conn) => (
              <ConnectionRow key={conn.app} conn={conn} onDetails={() => setDetailsApp(conn.app)} />
            ))}
          </Card>
        )}
        <OtherAppsSection />
      </section>

      {directConnections.length > 0 && (
        <section className="space-y-2.5">
          <SectionTitle hint={t("connections.directGroupHint")}>{t("connections.directGroupTitle")}</SectionTitle>
          <Card className="divide-y divide-line">
            {directConnections.map((conn) => (
              <ConnectionRow key={conn.app} conn={conn} onDetails={() => setDetailsApp(conn.app)} />
            ))}
          </Card>
        </section>
      )}

      <p className="text-[0.8125rem] text-ink-3">{t("connections.detailsNote")}</p>

      <p className="border-t border-line pt-4 text-[0.8125rem] text-ink-3">
        {t("connections.advancedMcpNote")}{" "}
        <Link to="/settings?section=advanced" className="font-medium text-accent underline underline-offset-2 hover:text-ink">
          {t("connections.advancedMcpLink")}
        </Link>
        .
      </p>

      {details && <ConnectionDetailsModal conn={details} onClose={() => setDetailsApp(null)} />}
    </div>
  );
}

function ConnectionRow({ conn, onDetails }: { conn: Connection; onDetails: () => void }) {
  const t = useT();
  const locale = useLocale();
  const switchId = useId();
  const connected = conn.state === "ready" || conn.state === "disabled";
  const linked = conn.state !== "needs-setup";
  const activeAccounts = activeAccountsOf(conn);
  const unavailable = unavailableHostedAccounts(conn);
  const accountSummary = activeAccounts.length > 0 ? activeAccounts.map(displayAccount).join(", ") : conn.account;
  const meta = [
    linked ? accessLabel(conn.access ?? "ask") : null,
    linked && conn.disclosurePolicy === "trust" ? t("disclosure.sensitiveTrustedBadge") : null,
    activeAccounts.length > 1 ? t("connections.accountCount", { count: activeAccounts.length }) : null,
    accountSummary,
    activeAccounts.length <= 1 ? conn.accountType : null,
    conn.lastUsedAt ? t("connections.lastUsed", { when: relativeTimeMidSentence(conn.lastUsedAt, locale) }) : null,
  ].filter(Boolean);

  return (
    <div className="px-4 py-4 sm:px-5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:gap-4">
        <div className="flex min-w-0 flex-1 items-start gap-3.5">
          <AppIcon app={conn.app} />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
              <h3 className="text-[0.9375rem] font-semibold text-ink">{conn.name}</h3>
              <ConnectionPill conn={conn} />
              {conn.connector === "direct" && (
                <span className="rounded-full bg-sunken px-2 py-0.5 text-[0.6875rem] font-medium text-ink-3">{t("connections.directBadge")}</span>
              )}
            </div>
            <p className="mt-1 text-sm text-ink-2">{t(`connections.description.${conn.app}`)}</p>
            {meta.length > 0 && <p className="mt-1 text-[0.8125rem] break-words text-ink-3">{meta.join(" · ")}</p>}
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1">
          {conn.state === "needs-setup" && (
            <Button variant="primary" onClick={() => openConnect(conn.app)}>
              {t("connections.connect")}
            </Button>
          )}
          {conn.state === "ready" && (
            <Button size="sm" variant="ghost" icon={<Plus className="size-3.5" aria-hidden />} onClick={() => openConnect(conn.app, true)}>
              {t("connections.addAccount")}
            </Button>
          )}
          {connected && (
            <label htmlFor={switchId} className="inline-flex min-h-10 cursor-pointer items-center gap-2.5 pr-2 text-sm text-ink-2 select-none">
              <Switch
                id={switchId}
                label={t("connections.switchLabel", { name: conn.name, state: conn.state === "ready" ? t("common.on") : t("common.off") })}
                checked={conn.state === "ready"}
                onChange={(on) => void attempt(() => api.setEnabled(conn.app, on)).then((updated) => updated && applyConnection(updated))}
              />
              <span className="min-w-7">{conn.state === "ready" ? t("common.on") : t("common.off")}</span>
            </label>
          )}
          <Button variant="ghost" onClick={onDetails} aria-label={t("connections.detailsAria", { name: conn.name })}>
            {t("connections.details")}
            <ChevronRight className="size-4" aria-hidden />
          </Button>
        </div>
      </div>

      {(conn.state === "needs-attention" || unavailable.length > 0) && (
        <div role="status" className="mt-3.5 flex flex-col gap-3 rounded-xl bg-warn-soft px-3.5 py-3 sm:ml-[3.375rem] sm:flex-row sm:items-center">
          <div className="flex min-w-0 flex-1 items-start gap-2.5">
            <TriangleAlert className="mt-0.5 size-4.5 shrink-0 text-warn" aria-hidden />
            {unavailable.length > 0 ? (
              <UnavailableAccounts accounts={unavailable} />
            ) : (
              <p className="text-sm text-ink-2 [overflow-wrap:anywhere]">{conn.attention ?? t("connections.needsReconnect", { name: conn.name })}</p>
            )}
          </div>
          <Button
            variant="secondary"
            icon={<RefreshCw className="size-4" aria-hidden />}
            onClick={() => openConnect(conn.app)}
            className="h-auto! min-h-10 max-w-full self-start py-2 whitespace-normal! sm:self-auto"
          >
            {t("connections.reconnect")}
          </Button>
        </div>
      )}
    </div>
  );
}
