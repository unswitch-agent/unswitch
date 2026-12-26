// Every saved choice, grouped by the service it belongs to. One row per model, account or site.
import { PAGE_CATEGORY } from "@shared/pages";
import type { DispatchPermission } from "../../../shared/dispatch-permissions.ts";
import { useState } from "react";
import { AppIcon, ProviderMark } from "@/design/icons";
import { Button, Card, SectionTitle, SettingRow } from "@/design/ui";
import { ChangeList, permissionContent, permissionPurpose, revokePermissions } from "@/features/chat/DispatchPermissions";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { useSavedPermissions } from "@/lib/useSavedPermissions";

/** The service a row belongs to. Models and apps never share a group, even under one name. */
function serviceOf({ provider, model, app, changes, purpose }: DispatchPermission): string {
  if (model) return "model:" + provider;
  if (purpose === "Website") return "browser";
  return app ?? changes?.app ?? (provider === "OpenBudget" ? "openbudget" : provider.replace(/^http\./, ""));
}

/** The vault writes `label · #shortened-id · mailbox`. The user's own mailbox is "me" and needs no mention. */
function accountParts(account = "") {
  const [, label = account, id, mailbox] = /^(.*?) ?·? ?(#[0-9a-f]{10})(?: · ([^·]+))?/.exec(account) ?? [];
  return { label, id, mailbox: mailbox === "me" ? undefined : mailbox?.trim() };
}

/** Rows that answer the same question. Older versions saved one for every mix of content, operation or task. */
function subjectOf(row: DispatchPermission): string {
  if (row.changes) return "change:" + row.id;
  if (row.model) return "model:" + row.model;
  if (row.purpose === "Website") return "site:" + row.provider + ":" + row.category;
  const { label, id, mailbox } = accountParts(row.account);
  return [row.purpose, row.category, id ?? label, mailbox].join(":");
}

export function groupPermissions(saved: readonly DispatchPermission[]) {
  const services = new Map<string, Map<string, DispatchPermission[]>>();
  for (const row of saved) {
    const service = serviceOf(row), subject = subjectOf(row);
    const subjects = services.get(service) ?? new Map<string, DispatchPermission[]>();
    services.set(service, subjects.set(subject, [...subjects.get(subject) ?? [], row]));
  }
  return [...services].map(([service, subjects]) => ({ service, rows: [...subjects.values()] }));
}

/** Say where the choice applies, once, however many older rows it is made of. */
function Reach({ rows }: { rows: DispatchPermission[] }) {
  const t = useT();
  const schedules = useApp(s => s.schedules);
  const places = rows.some(row => row.reach === "everywhere") ? [t("dispatch.everywhere")] : [...new Set(rows.map(row =>
    row.reach === "schedules" ? t("dispatch.schedulesOnly") : row.reach === "pages" ? t(row.category === PAGE_CATEGORY.inbox ? "dispatch.inboxPage" : "dispatch.calendarPage") : row.task === "today" ? t("dispatch.today")
    : row.task ? t("dispatch.task", { task: schedules.find(item => item.id === row.task)?.name ?? row.task }) : t("dispatch.interactive")))];
  return places.map(place => <span key={place} className="block text-xs text-ink-3">{place}</span>);
}

function SavedRow({ rows, reload }: { rows: DispatchPermission[]; reload: () => void }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const row = rows[0];
  if (!row) return null;
  const site = row.purpose === "Website";
  const { mailbox } = accountParts(row.account);
  const account = row.accountName ? [row.accountName, mailbox].filter(Boolean).join(" · ") : row.account;
  const whole = rows.some(item => item.purpose === "Model");
  const content = row.changes ? undefined : row.model
    ? whole ? t("dispatch.wholeModel") : [...new Set(rows.flatMap(item => permissionContent(t, item).split(" · ")))].join(" · ")
    : site ? permissionContent(t, row) : `${permissionPurpose(t, row.purpose)} · ${permissionContent(t, row)}`;
  const title = row.model ?? (site ? row.provider : account) ?? content;
  const revoke = async () => {
    setBusy(true);
    if (!await revokePermissions(rows)) useApp.getState().toast(t("dispatch.failed"), "bad");
    setBusy(false);
    reload();
  };
  return (
    <SettingRow title={<span className="block min-w-0 [overflow-wrap:anywhere]">
      <bdi className="block">{row.changes && !account ? t("dispatch.change") : title}</bdi>
      {row.changes ? <ChangeList changes={row.changes} scheduled={row.reach === "everywhere"} />
        : content !== title && <span className="block text-sm font-normal text-ink-2">{content}</span>}
      <span className="font-normal"><Reach rows={rows} /></span>
    </span>}>
      <Button size="sm" disabled={busy} aria-label={`${t("sensitive.revoke")} · ${title ?? ""}`} onClick={() => void revoke()}>{t("sensitive.revoke")}</Button>
    </SettingRow>
  );
}

const PLUGIN_SERVICES = ["garmin", "oura", "openbudget", "browser"] as const;

function ServiceGroup({ service, rows, reload }: { service: string; rows: DispatchPermission[][]; reload: () => void }) {
  const t = useT();
  const provider = service.startsWith("model:") ? service.slice(6) : undefined;
  const providerName = useApp(s => provider && s.providers.find(p => p.id === provider)?.name);
  const conn = useApp(s => s.connections.find(c => c.app === service));
  const plugin = PLUGIN_SERVICES.find(id => id === service);
  const name = provider ? providerName ?? provider : conn?.name ?? (plugin ? t(`schedules.connector.${plugin}`) : service);
  return (
    <Card data-hands="" role="group" aria-label={name} data-permission-service={service}>
      <h3 className="flex items-center gap-2.5 border-b border-line px-4 py-3 text-sm font-semibold sm:px-5">
        {provider ? <ProviderMark id={provider} size="xs" /> : <AppIcon app={conn?.app ?? plugin ?? "composio"} size="xs" />}
        <bdi className="min-w-0 [overflow-wrap:anywhere]">{name}</bdi>
      </h3>
      <div className="divide-y divide-line">
        {rows.map(items => <SavedRow key={items[0]?.id} rows={items} reload={reload} />)}
      </div>
    </Card>
  );
}

export function SavedPermissions() {
  const t = useT();
  const { permissions, error, reload } = useSavedPermissions();
  const groups = groupPermissions(permissions?.saved ?? []);
  return (
    <section>
      <SectionTitle hint={t("dispatch.hint")}>{t("dispatch.title")}</SectionTitle>
      {error ? <Card><SettingRow title={t("dispatch.error")}><Button onClick={reload}>{t("common.tryAgain")}</Button></SettingRow></Card>
        : groups.length ? <div className="space-y-3">{groups.map(group => <ServiceGroup key={group.service} {...group} reload={reload} />)}</div>
        : <Card><p className="px-4 py-3 text-sm text-ink-2">{t(permissions ? "dispatch.empty" : "common.loading")}</p></Card>}
    </section>
  );
}
