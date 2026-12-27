import { isAttachmentStorageApp, verifiedStorageAccount } from "../../../shared/attachment-storage.ts";
import type { AccessLevel, AppId, ConnectedAccount, Connection } from "@shared/types";
import { Check, ExternalLink, Pencil, Plus, RefreshCw, Trash2, TriangleAlert, Unplug, X } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Button, Card, Choices, Modal, Notice, SectionTitle, SettingRow, StatusPill, Switch, TextInput } from "@/design/ui";
import { api } from "@/lib/api";
import { relativeTime, shortDate } from "@/lib/format";
import { useLocale, useT } from "@/lib/i18n";
import { ConfirmOnComputer } from "@/features/folders/ConfirmOnComputer";
import { type ShownAccount, showOnPage, usePageAccounts } from "@/features/pages/pageAccounts";
import type { AccountPage } from "@shared/pages";
import { attempt, useApp } from "@/lib/store";
import { useSavedPermissions } from "@/lib/useSavedPermissions";
import { consentControlId, disclosureTrustControlId } from "./consentControls";
import { DisclosurePolicyControl } from "./DisclosurePolicyControl";
import { ReadPolicyChoices } from "./PluginReadPermissionsControl";
import { confirmRoutineEdits, SensitiveChanges } from "./SensitiveChanges";
import { accessOptions, allAccountsOf, ConnectionPill, unavailableHostedAccounts } from "./shared";

export const openConnect = (app: AppId, addAnother = false) =>
  useApp.getState().set({ connectApp: app, connectAddAnother: addAnother });

export const applyConnection = (updated: Connection) => {
  useApp.getState().set({
    connections: useApp.getState().connections.map((c) => (c.app === updated.app ? updated : c)),
  });
};

function DetailRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-h-12 flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 py-2.5">
      <span className="text-sm text-ink-3">{label}</span>
      <span className="min-w-0 text-sm font-medium break-words text-ink">{children}</span>
    </div>
  );
}

function AccountListRow({ conn, account, mixed }: { conn: Connection; account: ConnectedAccount; mixed: boolean }) {
  const t = useT();
  const locale = useLocale();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(account.alias ?? "");
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState(false);

  const saveAlias = async () => {
    setSaving(true);
    const updated = await attempt(() => api.setAccountAlias(conn.app, account.id, draft.trim()));
    setSaving(false);
    if (updated) {
      applyConnection(updated);
      setEditing(false);
      useApp.getState().toast(t("connections.labelSaved"), "ok");
    }
  };

  const removeOne = async () => {
    setRemoving(true);
    const updated = await attempt(() => api.removeAccount(conn.app, account.id));
    setRemoving(false);
    if (updated) {
      applyConnection(updated);
      useApp.getState().toast(t("connections.accountRemoved"));
    }
  };

  if (editing) {
    return (
      <form
        className="flex flex-wrap items-center gap-2 px-4 py-3"
        onSubmit={(e) => {
          e.preventDefault();
          void saveAlias();
        }}
      >
        <div className="min-w-0 flex-1 basis-40">
          <TextInput
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={t("connections.labelPlaceholder")}
            aria-label={t("connections.editLabel")}
            maxLength={40}
            autoFocus
          />
        </div>
        <Button type="submit" size="sm" variant="primary" loading={saving} icon={<Check className="size-3.5" aria-hidden />}>
          {t("common.save")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={saving}
          icon={<X className="size-3.5" aria-hidden />}
          onClick={() => {
            setDraft(account.alias ?? "");
            setEditing(false);
          }}
        >
          {t("common.cancel")}
        </Button>
      </form>
    );
  }

  const showSubLabel = Boolean(account.alias && account.alias.toLowerCase() !== account.label.toLowerCase());
  const subParts = [showSubLabel ? account.label : null, account.connectedAt ? shortDate(account.connectedAt, locale) : null].filter(Boolean);

  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 py-3">
      <div className="min-w-0 flex-1 basis-44">
        <div className="flex flex-wrap items-center gap-2">
          <span className="min-w-0 text-sm font-medium text-ink [overflow-wrap:anywhere]">{account.alias || account.label}</span>
          {mixed && account.status === "active" && <StatusPill tone="ok">{t("connections.connected")}</StatusPill>}
          {account.status === "needs-attention" && <StatusPill tone="warn">{t("connections.accountNeedsAttention")}</StatusPill>}
          {account.status === "inactive" && <StatusPill tone="neutral">{t("connections.accountInactive")}</StatusPill>}
        </div>
        {subParts.length > 0 && <p className="mt-0.5 text-[0.875rem] text-ink-3 [overflow-wrap:anywhere]">{subParts.join(" · ")}</p>}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <Button
          size="sm"
          variant="ghost"
          icon={<Pencil className="size-3.5" aria-hidden />}
          onClick={() => {
            setDraft(account.alias ?? "");
            setEditing(true);
          }}
        >
          {t("connections.editLabel")}
        </Button>
        {conn.connector === "direct" && (
          <Button
            size="sm"
            variant="ghost"
            loading={removing}
            icon={<Trash2 className="size-3.5" aria-hidden />}
            onClick={() => void removeOne()}
          >
            {t("connections.removeAccount")}
          </Button>
        )}
      </div>
    </div>
  );
}

/** Which of this app's accounts a page reads by itself. Apart from what a chat may read. */
function PageAccounts({ conn, page }: { conn: Connection; page: AccountPage }) {
  const t = useT();
  const accounts = usePageAccounts(page).filter(item => item.conn.app === conn.app);
  const [busy, setBusy] = useState(false);
  const change = async (item: ShownAccount, on: boolean) => {
    setBusy(true);
    await showOnPage(page, [item], on);
    setBusy(false);
  };
  if (!accounts.length) return null;
  return (
    <section data-consent-control={consentControlId("account-read-page")} data-page={page}>
      <SectionTitle hint={t("pages.direct")}>{t(`pages.${page}.showOn`)}</SectionTitle>
      <Card className="divide-y divide-line">
        {accounts.map(item => (
          <SettingRow key={JSON.stringify(item.known)} title={<bdi className="[overflow-wrap:anywhere]">{item.name}</bdi>}>
            <Switch checked={!!item.source} disabled={busy || !item.source && (conn.state !== "ready" || item.account.status !== "active")} label={t(`pages.${page}.showNamed`, { name: item.name })} onChange={on => void change(item, on)} />
          </SettingRow>
        ))}
      </Card>
    </section>
  );
}

export function ConnectionDetailsModal({ conn, onClose }: { conn: Connection; onClose: () => void }) {
  const t = useT();
  const locale = useLocale();
  const [confirming, setConfirming] = useState(false);
  const [confirmUninstall, setConfirmUninstall] = useState(false);
  const [busy, setBusy] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const isDirect = conn.connector === "direct";
  const linked = conn.state !== "needs-setup";
  const accounts = allAccountsOf(conn);
  const mixed = unavailableHostedAccounts(conn).length > 0;

  const access: AccessLevel = conn.access ?? "ask";
  const { permissions, reload } = useSavedPermissions(conn);
  const gaps = permissions?.unconfirmed;
  // Confirming saves the choice shown here again, this time with the vault.
  const unconfirmed = (conn.readPolicy ?? "allow") === "allow" && Boolean(gaps?.chats.includes(conn.app) || gaps?.schedules.includes(conn.app));
  const unconfirmedEdits = Boolean(gaps?.edits.includes(conn.app));
  const confirmEdits = () => access === "write" ? api.setAccess(conn.app, access) : confirmRoutineEdits(conn);
  const save = async (request: () => Promise<Connection>) => {
    setBusy(true);
    try {
      const updated = await attempt(request);
      if (updated) applyConnection(updated);
      return Boolean(updated);
    } finally {
      setBusy(false);
    }
  };

  const disconnect = async () => {
    setBusy(true);
    const done = await attempt(() => api.disconnect(conn.app));
    setBusy(false);
    if (done) {
      applyConnection(done);
      setConfirming(false);
      useApp.getState().toast(t("connections.disconnectedToast", { name: conn.name }));
    }
  };

  const uninstall = async () => {
    setBusy(true);
    const removed = await attempt(() => api.uninstallConnector(conn.app));
    setBusy(false);
    if (removed) {
      applyConnection(removed);
      setConfirmUninstall(false);
      onClose();
    }
  };

  const refreshAccounts = async () => {
    setSyncing(true);
    const synced = await attempt(() => api.syncConnections({ force: true, app: conn.app }), t("connections.checkError"));
    setSyncing(false);
    if (synced) {
      useApp.getState().set({ connections: synced.connections });
      useApp.getState().toast(t("connections.accountsSynced"), "ok");
    }
  };

  const startConnect = (addAnother = false) => {
    onClose();
    openConnect(conn.app, addAnother);
  };

  return (
    <Modal
      open voice="hands"
      onOpenChange={(open) => !open && onClose()}
      title={conn.name}
      description={t(`connections.description.${conn.app}`)}
      scrollDescription
      footer={
        conn.state === "needs-setup" ? (
          <Button variant="primary" className="h-auto! min-h-10 max-w-full py-2 whitespace-normal!" onClick={() => startConnect(false)}>
            {t("parts.connect.connect", { name: conn.name })}
          </Button>
        ) : conn.state === "needs-attention" || mixed ? (
          <Button variant="primary" disabled={syncing} icon={<RefreshCw className="size-4" aria-hidden />} onClick={() => startConnect(false)}>
            {t("connections.reconnect")}
          </Button>
        ) : undefined
      }
    >
      <div className="space-y-7">
        <section>
          <SectionTitle
            action={
              linked && conn.live && !isDirect ? (
                <Button size="sm" variant="ghost" loading={syncing} icon={<RefreshCw className="size-3.5" aria-hidden />} onClick={refreshAccounts}>
                  {t("connections.refreshAccounts")}
                </Button>
              ) : undefined
            }
          >
            {linked ? t("connections.accounts") : t("connections.account")}
          </SectionTitle>
          <Card className="divide-y divide-line">
            <DetailRow label={t("common.status")}>
              <ConnectionPill conn={conn} />
            </DetailRow>
            {linked ? (
              <>
                {accounts.map((acct) => (
                  <AccountListRow key={acct.id} conn={conn} account={acct} mixed={mixed} />
                ))}
                {conn.accountType && <DetailRow label={t("connections.accountType")}>{conn.accountType}</DetailRow>}
                <DetailRow label={t("connections.lastUsedLabel")}>{relativeTime(conn.lastUsedAt, locale)}</DetailRow>
              </>
            ) : (
              <DetailRow label={t("connections.signedInAs")}>{t("connections.notConnectedYet")}</DetailRow>
            )}
          </Card>
          {linked && (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <Button size="sm" variant="secondary" icon={<Plus className="size-4" aria-hidden />} onClick={() => startConnect(true)}>
                {t(conn.app === "mac-calendar" ? "serverAccount.macAnother" : "connections.addAnotherAccount")}
              </Button>
              {conn.live && !isDirect && (
                <a
                  href="https://connect.composio.dev"
                  target="_blank"
                  rel="noreferrer noopener"
                  className="inline-flex h-9 items-center gap-1.5 rounded-lg px-2.5 text-[0.875rem] font-semibold text-ink-2 hover:bg-hover hover:text-ink"
                >
                  {t("connections.manageInComposio")}
                  <ExternalLink className="size-3.5" aria-hidden />
                </a>
              )}
            </div>
          )}
          {conn.state === "needs-attention" && conn.attention && (
            <Notice tone="warn" className="mt-3" icon={<TriangleAlert className="size-4.5" aria-hidden />}>
              {conn.attention}
            </Notice>
          )}
          <p className="mt-2.5 text-[0.875rem] text-ink-3">
            {conn.app === "mac-calendar" ? t("serverAccount.macLimits") : conn.app === "dropbox" ? `${t("dropbox.limits")} ${t("connections.directAccountNote")}` : isDirect
              ? conn.app === "icloud-drive"
                ? t("connections.directDriveNote")
                : `${t("connections.multiAccountHint", { name: conn.name })} ${t("connections.directAccountNote")}`
              : linked
                ? `${t("connections.multiAccountHint", { name: conn.name })} ${t("connections.realAccountNote", { vendor: conn.vendor })}`
                : t("connections.opensSignInNote", { vendor: conn.vendor })}
          </p>
        </section>

        <section data-consent-control={consentControlId("account-read-auto")}>
          <SectionTitle hint={t("connections.readPolicy.hint")}>{t("connections.readPolicy.title")}</SectionTitle>
          <ReadPolicyChoices
            perChat
            compact
            label={t("connections.readPolicy.title")}
            value={conn.readPolicy ?? "allow"}
            onChange={(value) => void save(() => api.setReadPolicy(conn.app, value, conn.accounts))}
            disabled={!linked || busy}
          />
          {unconfirmed && linked && (
            <Notice className="mt-3 flex-wrap" action={
              <Button size="sm" disabled={busy} aria-label={t("connections.readPolicy.confirmFor", { name: conn.name })}
                onClick={() => void save(() => api.setReadPolicy(conn.app, "allow", conn.accounts)).then(reload)}>
                {t("connections.readPolicy.confirm")}
              </Button>
            }>{t("connections.readPolicy.unconfirmed")}</Notice>
          )}
          {conn.accountReadGrants?.map(grant => {
            const account = accounts.find(a => (isDirect ? a.id : a.composioId) === grant.accountId && a.connectedAt === grant.connectedAt);
            const name = [account?.alias || account?.label || grant.accountId, grant.providerScope !== "me" && grant.providerScope].filter(Boolean).join(" / ");
            const label = t("connections.readPolicy.savedFor", { name });
            return <div key={JSON.stringify(grant)} className="mt-2 flex flex-wrap items-center justify-between gap-2 text-sm">
              <span className="min-w-0 flex-1 basis-36 [overflow-wrap:anywhere]">{label}</span>
              <Button size="sm" variant="secondary" aria-label={`${t("sensitive.revoke")} · ${label}`}
                disabled={busy} onClick={() => void save(() => api.revokeAccountRead(conn.app, grant))}>
                {t("sensitive.revoke")}
              </Button>
            </div>;
          })}
        </section>

        <PageAccounts conn={conn} page="inbox" />
        <PageAccounts conn={conn} page="calendar" />

        {isAttachmentStorageApp(conn.app) && (() => {
          const storageApp = conn.app;
          return accounts.map(account => {
            const accountId = account.composioId, connectedAt = account.connectedAt;
            if (!accountId || !connectedAt || account.status !== "active" || !verifiedStorageAccount(accountId, connectedAt, storageApp)) return null;
            const title = t("connections.attachmentStorage.title", { name: account.alias || account.label });
            const rule = conn.attachmentStorage?.find(g => g.accountId === accountId && g.connectedAt === connectedAt);
            return <section key={accountId} data-consent-control={consentControlId("attachment-storage")} className="min-w-0 [overflow-wrap:anywhere]">
              <SectionTitle hint={t("connections.attachmentStorage.hint")}>{title}</SectionTitle>
              <Choices<"allow" | "ask" | "block"> label={title} value={rule?.policy ?? "ask"}
                options={(["ask", "allow", "block"] as const).map(value => ({ value, label: t(`connections.attachmentStorage.${value}`) }))}
                onChange={value => void save(() => api.setAttachmentStorage(storageApp, accountId, connectedAt, value))}
                disabled={!linked || busy} />
            </section>;
          });
        })()}

        <section>
          <SectionTitle hint={linked ? t("connections.appliesToAll", { name: conn.name }) : t("connections.availableOnceConnected")}>
            {t("connections.changes")}
          </SectionTitle>
          <Choices<AccessLevel>
            label={t("connections.changes")}
            value={access}
            onChange={level => level !== access && void save(() => api.setAccess(conn.app, level))}
            options={accessOptions(conn)}
            disabled={!linked || busy}
          />
          {conn.app === "icloud-drive" && <ConfirmOnComputer waiting={busy && !confirming} className="mt-3" />}
          {unconfirmedEdits && linked && (
            <Notice className="mt-3 flex-wrap" action={
              <Button size="sm" disabled={busy} aria-label={t("connections.edits.confirmFor", { name: conn.name })}
                onClick={() => void save(confirmEdits).then(reload)}>
                {t("connections.readPolicy.confirm")}
              </Button>
            }>{t("connections.edits.unconfirmed")}</Notice>
          )}
          <SensitiveChanges conn={conn} busy={busy} save={save} />
        </section>

        <section data-consent-control={disclosureTrustControlId("connection")}>
          <SectionTitle hint={t("connections.disclosureHint", { name: conn.name })}>{t("disclosure.sensitiveCheck")}</SectionTitle>
          <DisclosurePolicyControl
            label={`${t("disclosure.sensitiveCheck")}: ${conn.name}`}
            value={conn.disclosurePolicy ?? "ask"}
            onChange={value => void save(() => api.setDisclosurePolicy(conn.app, value))}
            disabled={!linked || busy}
          />
        </section>

        {linked && (
          <section>
            <SectionTitle>{t("connections.disconnect")}</SectionTitle>
            {confirming ? (
              <div className="rounded-2xl border border-line bg-bad-soft px-4 py-4">
                <p className="row-title">{t("connections.disconnectConfirmTitle", { name: conn.name })}</p>
                <p className="mt-1 text-sm text-ink-2">
                  {isDirect ? t("connections.disconnectConfirmBody") : t("connections.disconnectConfirmBodyComposio")}
                </p>
                <div className="mt-4 flex flex-wrap gap-2">
                  <Button variant="danger" loading={busy} icon={<Unplug className="size-4" aria-hidden />} onClick={disconnect}>
                    {t("connections.disconnect")}
                  </Button>
                  <Button variant="ghost" onClick={() => setConfirming(false)} disabled={busy}>
                    {t("connections.keepConnected")}
                  </Button>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="min-w-0 flex-1 basis-56 text-sm text-ink-2">{t("connections.disconnectDesc", { name: conn.name })}</p>
                <Button variant="danger" icon={<Unplug className="size-4" aria-hidden />} disabled={busy} onClick={() => setConfirming(true)}>
                  {t("connections.disconnect")}
                </Button>
              </div>
            )}
          </section>
        )}
        {conn.webProtectionInstalled && !conn.uninstalled && (
          <section>
            <SectionTitle>{t("connections.uninstall")}</SectionTitle>
            <p className="mb-3 break-words text-sm text-ink-2">{t("connections.uninstallDesc", { name: conn.name })}</p>
            <div className="flex flex-wrap gap-2">
              <Button variant="danger" loading={busy} onClick={() => (confirmUninstall ? void uninstall() : setConfirmUninstall(true))}>
                {t(confirmUninstall ? "connections.confirmUninstall" : "connections.uninstall")}
              </Button>
              {confirmUninstall && (
                <Button variant="ghost" disabled={busy} onClick={() => setConfirmUninstall(false)}>
                  {t("common.cancel")}
                </Button>
              )}
            </div>
          </section>
        )}
      </div>
    </Modal>
  );
}
