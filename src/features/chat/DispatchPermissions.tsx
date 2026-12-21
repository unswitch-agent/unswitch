import type { DispatchPermission, DispatchPermissions } from "../../../shared/dispatch-permissions.ts";
import { BROWSER_SITE_USES, type BrowserSiteUse } from "../../../shared/browser-navigation.ts";
import { useRef, useState } from "react";
import { Button, Card, SectionTitle, SettingRow } from "@/design/ui";
import { api } from "@/lib/api";
import { useLocale, useT } from "@/lib/i18n";
import { accountChangeLabel } from "@/features/connections/shared";
import { useApp } from "@/lib/store";
import { useFocusReload } from "@/lib/useFocusReload";
import { RememberPermission } from "./ApprovalPermissionChoice";

function usePermissions() {
  const revision = useApp(s => s.permissionRevision);
  const [permissions, setPermissions] = useState<DispatchPermissions>();
  const [error, setError] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const current = useRef(0);
  useFocusReload(async active => {
    const request = ++current.current;
    try {
      const next = await api.dispatchPermissions();
      if (!Array.isArray(next.saved)) throw new Error("Invalid permission list");
      if (active() && current.current === request) {
        setPermissions(next);
        setError(false);
      }
    } catch {
      if (active() && current.current === request) setError(true);
    }
  }, [revision, refresh], { onVisibility: true });
  return { permissions, error, reload: () => setRefresh(n => n + 1) };
}

const isSiteUse = (value: string): value is BrowserSiteUse => BROWSER_SITE_USES.some(use => use === value);

function ChangeList({ changes }: { changes: NonNullable<DispatchPermission["changes"]> }) {
  const locale = useLocale();
  const conn = useApp(s => s.connections.find(c => c.app === changes.app));
  if (!conn) return null;
  return <>{changes.list.map(change => {
    const label = accountChangeLabel(conn, change, locale);
    return <bdi key={label} className="block text-xs text-ink-2">{label}</bdi>;
  })}</>;
}

function PermissionScope({ permission }: { permission: DispatchPermission }) {
  const t = useT();
  const { provider, model, purpose, account, category, task } = permission;
  const appName = useApp(s => permission.changes && s.connections.find(c => c.app === permission.changes?.app)?.name);
  const name = useApp(s => task && s.schedules.find(item => item.id === task)?.name);
  if (permission.onceOnly) return (
    <bdi className="block whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">{category}</bdi>
  );
  if (permission.changes) return (
    <span className="block min-w-0 [overflow-wrap:anywhere]">
      <strong className="block font-semibold"><bdi>{appName ?? provider}</bdi></strong>
      <span className="block text-sm text-ink-2">{t("dispatch.change")}</span>
      <ChangeList changes={permission.changes} />
      {account && <bdi className="block text-sm">{account}</bdi>}
      <span className="block text-xs text-ink-3">{t("dispatch.interactive")}</span>
    </span>
  );
  const operation = purpose === "Conversation" ? t("dispatch.conversation")
    : purpose === "Read" ? t("dispatch.read")
    : purpose === "Read attachment" ? t("dispatch.attachment")
    : purpose === "Website" ? t("dispatch.website")
    : purpose === "Speech synthesis" ? t("dispatch.speech") : purpose;
  const content = purpose === "Website" && isSiteUse(category) ? t(`browser.site.${category}`) : model ? category.split(", ").map(item => {
    if (item === "conversation text") return t("dispatch.text");
    if (item === "tools and results") return t("dispatch.tools");
    if (item === "attachments") return t("dispatch.files");
    return item;
  }).join(" · ") : category === "Account data" ? t("dispatch.account")
    : category === "Investment records" ? t("openbudget.investmentReads")
    : category === "Bank records" ? t("openbudget.bankReads")
    : category === "Financial records" ? t("dispatch.finance")
    : category === "Files" ? t("dispatch.documents") : category === "Text" ? t("dispatch.textInput") : category;
  return (
    <span className="block min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">
      <strong className="block font-semibold"><bdi>{provider}</bdi>{model && <> / <bdi>{model}</bdi></>}</strong>
      <span className="block text-sm text-ink-2">{operation} · {content}</span>
      {account && <bdi className="block text-sm">{account}</bdi>}
      {permission.detail && <bdi className="mt-1 block text-xs text-ink-2">{permission.detail}</bdi>}
      <span className="block text-xs text-ink-3">{task === "today" ? t("dispatch.today") : task ? t("dispatch.task", { task: name ? name + " (" + task + ")" : task }) : t("dispatch.interactive")}</span>
    </span>
  );
}

function PermissionReview({ permission, reload, saved = false }: { permission: DispatchPermission; reload?: () => void; saved?: boolean }) {
  const t = useT();
  const [always, setAlways] = useState(false);
  const [busy, setBusy] = useState(false);
  const decide = async (action: Parameters<typeof api.decideDispatch>[1]) => {
    setBusy(true);
    try {
      await api.decideDispatch(permission, action);
      // A delayed or disconnected event stream must never leave a decided card actionable.
      if (!saved) useApp.setState(s => s.pendingPermission?.id === permission.id
        ? { pendingPermission: null, permissionRevision: (s.permissionRevision ?? 0) + 1 } : s);
      if (action === "always") useApp.getState().toast(t("parts.permission.saved"), "ok");
    } catch {
      useApp.getState().toast(t("dispatch.failed"), "bad");
    } finally {
      setBusy(false);
      reload?.();
    }
  };
  const scope = <PermissionScope permission={permission} />;
  if (saved) return (
    <SettingRow title={scope}>
      <Button size="sm" disabled={busy} onClick={() => void decide("revoke")}>{t("sensitive.revoke")}</Button>
    </SettingRow>
  );
  return (
    <div className={permission.chatId ? "w-full" : "mx-auto w-full max-w-[46rem] shrink-0 p-2 sm:px-6"}>
      <Card data-pending-permission={permission.id} className={permission.chatId ? "my-2 overflow-hidden border-accent/30" : "flex max-h-[min(80dvh,max(16rem,55dvh))] flex-col overflow-hidden border-accent/30"} role="region" aria-label={t("dispatch.ask")}>
        <div className="min-h-0 space-y-2 overflow-y-auto px-4 py-3 text-sm">
          <h2 className="font-semibold" role="status">{t("dispatch.ask")}</h2>
          {scope}
        </div>
        <div className="flex shrink-0 flex-wrap gap-2 border-t border-line bg-sunken/50 px-4 py-2">
          {(!permission.onceOnly || permission.changes) && <div className="w-full">
            <RememberPermission label={permission.purpose === "Website" ? t("dispatch.rememberSite", { site: permission.provider })
              : t(permission.changes ? "dispatch.rememberChanges" : permission.accountReads ? "dispatch.rememberReads" : "dispatch.remember")}
              note={permission.changes && <ChangeList changes={permission.changes} />} checked={always} onChange={setAlways} disabled={busy} />
          </div>}
          <Button variant="primary" className="h-auto! min-h-10 max-w-full py-2 whitespace-normal!" disabled={busy} onClick={() => void decide(always ? "always" : "once")}>
            {t(always ? "disclosure.policy.allow" : "web.permissions.once")}
          </Button>
          <Button variant="ghost" disabled={busy} onClick={() => void decide("deny")}>{t("web.policy.deny")}</Button>
        </div>
      </Card>
    </div>
  );
}

export function PendingPermission({ chatId }: { chatId?: string }) {
  const pending = useApp(s => s.pendingPermission?.chatId === chatId ? s.pendingPermission : null);
  return pending ? <PermissionReview key={pending.id} permission={pending} /> : null;
}

export function SavedPermissions() {
  const t = useT();
  const { permissions, error, reload } = usePermissions();
  return (
    <section>
      <SectionTitle hint={t("dispatch.hint")}>{t("dispatch.title")}</SectionTitle>
      <Card className="divide-y divide-line">
        {error ? <SettingRow title={t("dispatch.error")}><Button onClick={reload}>{t("common.tryAgain")}</Button></SettingRow>
          : permissions?.saved.length ? permissions.saved.map(permission =>
            <PermissionReview key={permission.id} permission={permission} reload={reload} saved />)
            : <p className="px-4 py-3 text-sm text-ink-2">{t(permissions ? "dispatch.empty" : "common.loading")}</p>}
      </Card>
    </section>
  );
}
