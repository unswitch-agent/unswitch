import { isAttachmentStorageApp, verifiedStorageAccount } from "../../../shared/attachment-storage.ts";
import { hasStandingGrant, isStandingGrantKind, sameStandingGrant, standingGrant } from "../../../shared/standing-grants.ts";
import type { AccessLevel, ActionKind, AppId, ConnectedAccount, Connection } from "@shared/types";
import { Check, ExternalLink, Pencil, Plus, RefreshCw, Trash2, TriangleAlert, Unplug, X } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Button, Card, Choices, Modal, Notice, SectionTitle, SettingRow, StatusPill, Switch, TextInput } from "@/design/ui";
import { api } from "@/lib/api";
import { relativeTime, shortDate } from "@/lib/format";
import { useLocale, useT } from "@/lib/i18n";
import { attempt, useApp } from "@/lib/store";
import { consentControlId, disclosureTrustControlId } from "./consentControls";
import { DisclosurePolicyControl } from "./DisclosurePolicyControl";
import { ReadPolicyChoices } from "./PluginReadPermissionsControl";
import { SensitiveChanges } from "./SensitiveChanges";
import { accessOptions, allAccountsOf, ConnectionPill, displayAccount, reviewCopy, unavailableHostedAccounts } from "./shared";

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
        {subParts.length > 0 && <p className="mt-0.5 text-[0.8125rem] text-ink-3 [overflow-wrap:anywhere]">{subParts.join(" · ")}</p>}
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
  const setAccess = (level: AccessLevel) => {
    if (level !== access) void attempt(() => api.setAccess(conn.app, level)).then((updated) => updated && applyConnection(updated));
  };

  const toggleReview = (kind: ActionKind, accountId: string, review: boolean) => {
    const grant = standingGrant(conn, kind, accountId);
    if (!grant) return;
    void attempt(() => api.setStanding(conn.app, grant, !review)).then((updated) => updated && applyConnection(updated));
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
      open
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
                  className="inline-flex h-9 items-center gap-1.5 rounded-lg px-2.5 text-[0.8125rem] font-semibold text-ink-2 hover:bg-hover hover:text-ink"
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
          <p className="mt-2.5 text-[0.8125rem] text-ink-3">
            {conn.app === "mac-calendar" ? t("serverAccount.macLimits") : isDirect
              ? conn.app === "icloud-drive"
                ? t("connections.directDriveNote")
                : `${t("connections.multiAccountHint", { name: conn.name })} ${t("connections.directAccountNote")}`
              : linked
                ? `${t("connections.multiAccountHint", { name: conn.name })} ${t("connections.realAccountNote", { vendor: conn.vendor })}`
                : t("connections.opensSignInNote", { vendor: conn.vendor })}
          </p>
        </section>

        <section>
          <SectionTitle hint={linked ? t("connections.appliesToAll", { name: conn.name }) : t("connections.availableOnceConnected")}>
            {t("connections.whatAssistantMayDo")}
          </SectionTitle>
          <Choices label={`${t("connections.whatAssistantMayDo")}: ${conn.name}`} value={access} onChange={setAccess} options={accessOptions()} disabled={!linked} />
        </section>

        <section data-consent-control={consentControlId("account-read-auto")}>
          <SectionTitle hint={t("connections.readPolicy.hint")}>{t("connections.readPolicy.title")}</SectionTitle>
          <ReadPolicyChoices
            perChat
            label={t("connections.readPolicy.title")}
            value={conn.readPolicy ?? "allow"}
            onChange={(value) => void attempt(() => api.setReadPolicy(conn.app, value)).then((updated) => updated && applyConnection(updated))}
            disabled={!linked}
          />
          {conn.accountReadGrants?.map(grant => {
            const account = accounts.find(a => (isDirect ? a.id : a.composioId) === grant.accountId && a.connectedAt === grant.connectedAt);
            const name = [account?.alias || account?.label || grant.accountId, grant.providerScope !== "me" && grant.providerScope].filter(Boolean).join(" / ");
            const label = t("connections.readPolicy.savedFor", { name });
            return <div key={JSON.stringify(grant)} className="mt-2 flex flex-wrap items-center justify-between gap-2 text-sm">
              <span className="min-w-0 flex-1 basis-36 [overflow-wrap:anywhere]">{label}</span>
              <Button size="sm" variant="secondary" aria-label={`${t("sensitive.revoke")} · ${label}`}
                onClick={() => void attempt(() => api.revokeAccountRead(conn.app, grant)).then(updated => updated && applyConnection(updated))}>
                {t("sensitive.revoke")}
              </Button>
            </div>;
          })}
        </section>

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
                onChange={value => void attempt(() => api.setAttachmentStorage(storageApp, accountId, connectedAt, value)).then(updated => updated && applyConnection(updated))}
                disabled={!linked || busy} />
            </section>;
          });
        })()}

        <section data-consent-control={disclosureTrustControlId("connection")}>
          <SectionTitle hint={t("disclosure.sensitiveCheckHint")}>{t("disclosure.sensitiveCheck")}</SectionTitle>
          <DisclosurePolicyControl
            variant="choices"
            label={`${t("disclosure.sensitiveCheck")}: ${conn.name}`}
            value={conn.disclosurePolicy ?? "ask"}
            onChange={(value) => {
              void attempt(() => api.setDisclosurePolicy(conn.app, value)).then((updated) => updated && applyConnection(updated));
            }}
            disabled={!linked}
          />
        </section>

        <SensitiveChanges conn={conn} onChange={applyConnection} />

        {(access === "ask" || conn.standing.length > 0) && (() => {
          const activeRows = conn.state === "ready" && access === "ask"
            ? accounts.filter((a) => a.status === "active").flatMap((account) =>
                conn.reviewActions.filter(kind => isStandingGrantKind(kind)).flatMap((kind) => {
                  const grant = standingGrant(conn, kind, account.id);
                  if (!grant) return [];
                  const review = !hasStandingGrant(conn, grant);
                  const copy = reviewCopy(kind);
                  return [{
                    key: `${account.id}:${kind}`,
                    grant,
                    title: `${displayAccount(account)} · ${copy.title}`,
                    description: review ? copy.description : t("connections.allowedWithoutAsking"),
                    review,
                    onToggle: (v: boolean) => toggleReview(kind, account.id, v),
                  }];
                }),
              )
            : [];
          // Render persisted standing grants even when the connector is disabled or needs attention so they stay inspectable and revocable.
          const persistedRows = conn.standing
            .filter((saved) => !saved.sensitive && !activeRows.some((r) => r.grant && sameStandingGrant(r.grant, saved)))
            .map((saved) => {
              const acct = accounts.find((a) => a.id === saved.accountId || a.composioId === saved.accountId);
              const copy = reviewCopy(saved.kind);
              const acctLabel = acct ? displayAccount(acct) : saved.accountId;
              return {
                key: `saved:${saved.accountId}:${saved.kind}:${saved.connectedAt}`,
                grant: saved,
                title: `${acctLabel} · ${copy.title}`,
                description: t("connections.allowedWithoutAsking"),
                review: false,
                onToggle: () => void attempt(() => api.setStanding(conn.app, saved, false)).then((updated) => updated && applyConnection(updated)),
              };
            });
          const rows = [...activeRows, ...persistedRows];
          if (rows.length === 0) return null;
          return (
            <section>
              <SectionTitle hint={linked ? t("connections.askMeFirstHint") : t("connections.availableOnceConnected")}>
                {t("connections.askMeFirst")}
              </SectionTitle>
              <Card className="divide-y divide-line">
                {rows.map((row) => (
                  <SettingRow key={row.key} title={<span className="[overflow-wrap:anywhere]">{row.title}</span>} description={row.description}>
                    <Switch label={`${row.title} · ${t("connections.askMeFirst")}`} checked={row.review} disabled={!row.grant} onChange={row.onToggle} />
                  </SettingRow>
                ))}
              </Card>
              <p className="mt-2.5 text-[0.8125rem] text-ink-3">{t("connections.lastingRuleNote")}</p>
            </section>
          );
        })()}

        {linked && (
          <section>
            <SectionTitle>{t("connections.disconnect")}</SectionTitle>
            {confirming ? (
              <div className="rounded-2xl border border-line bg-bad-soft px-4 py-4">
                <p className="text-[0.9375rem] font-medium text-ink">{t("connections.disconnectConfirmTitle", { name: conn.name })}</p>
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
                <Button variant="danger" icon={<Unplug className="size-4" aria-hidden />} onClick={() => setConfirming(true)}>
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
