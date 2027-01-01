import type { DispatchChoice, DispatchPermission } from "../../../shared/dispatch-permissions.ts";
import { BROWSER_SITE_USES, type BrowserSiteUse } from "../../../shared/browser-navigation.ts";
import { useState } from "react";
import { Button, Card } from "@/design/ui";
import { api } from "@/lib/api";
import { acceptDecisionClick } from "@/lib/decisionGuard";
import { useLocale, useT } from "@/lib/i18n";
import { useLivePermission } from "@/lib/live-reviews";
import { isOnHost } from "@/lib/onHost";
import { accountChangeLabel } from "@/features/connections/shared";
import { useApp } from "@/lib/store";
import { EventReviewCard } from "./EventReviewCard";
import { AttachmentNote, changeReach, RememberPermission } from "./ApprovalPermissionChoice";

const isSiteUse = (value: string): value is BrowserSiteUse => BROWSER_SITE_USES.some(use => use === value);

type Translate = ReturnType<typeof useT>;

/** `scheduled` is for a choice that automatic runs can use too. */
export function ChangeList({ changes, scheduled = false }: { changes: NonNullable<DispatchPermission["changes"]>; scheduled?: boolean }) {
  const locale = useLocale();
  const conn = useApp(s => s.connections.find(c => c.app === changes.app));
  if (!conn) return null;
  return <>{changes.list.map(change => {
    const label = accountChangeLabel(conn, change, locale);
    return <bdi key={label} className="block text-xs text-ink-2">{label}</bdi>;
  })}{scheduled && <AttachmentNote changes={changes.list} />}</>;
}

/** What the request sends or reads, in the words both the card and the saved list use. */
export function permissionContent(t: Translate, { purpose, category, model }: DispatchPermission): string {
  if (purpose === "Website") return isSiteUse(category) ? t(`browser.site.${category}`) : category;
  if (model) return category.split(", ").map(item => item === "conversation text" ? t("dispatch.text")
    : item === "tools and results" ? t("dispatch.tools") : item === "attachments" ? t("dispatch.files") : item).join(" · ");
  return category === "Account data" ? t("dispatch.account")
    : category === "Investment records" ? t("openbudget.investmentReads")
    : category === "Bank records" ? t("openbudget.bankReads")
    : category === "Financial records" ? t("dispatch.finance")
    : category === "Calendar" ? t("tile.type.calendar")
    : category === "Files" ? t("dispatch.documents") : category === "Text" ? t("dispatch.textInput") : category;
}

export function permissionPurpose(t: Translate, purpose: string): string {
  return purpose === "Conversation" ? t("dispatch.conversation")
    : purpose === "Read" ? t("dispatch.read")
    : purpose === "Read attachment" ? t("dispatch.attachment")
    : purpose === "Website" ? t("dispatch.website")
    : purpose === "Speech synthesis" ? t("dispatch.speech") : purpose;
}

/** What Always allow saves. A live card and a stopped run use the same words for the same permission. */
export function permissionRememberLabel(t: Translate, { changes, purpose, provider, model, accountReads, reach }: DispatchPermission): string {
  if (purpose === "Website") return t("dispatch.rememberSite", { site: provider });
  if (changes) return t(reach === "everywhere" ? "dispatch.rememberChangesEverywhere" : "dispatch.rememberChanges");
  if (model) return t("dispatch.rememberModel");
  if (reach === "schedules") return t("dispatch.rememberScheduledReads");
  return t(accountReads ? "dispatch.rememberReads" : "dispatch.remember");
}

function PermissionScope({ permission }: { permission: DispatchPermission }) {
  const t = useT();
  const { provider, model, purpose, account, category, task } = permission;
  const appName = useApp(s => permission.changes && s.connections.find(c => c.app === permission.changes?.app)?.name);
  const name = useApp(s => task && s.schedules.find(item => item.id === task)?.name);
  if (permission.event) return <EventReviewCard event={permission.event} request={category} />;
  if (permission.onceOnly) return (
    <bdi className="block whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">{category}</bdi>
  );
  if (permission.changes) return (
    <span className="block min-w-0 [overflow-wrap:anywhere]">
      <strong className="block font-semibold"><bdi>{appName ?? provider}</bdi></strong>
      <span className="block text-sm text-ink-2">{t("dispatch.change")}</span>
      <ChangeList changes={permission.changes} />
      {account && <bdi className="block text-sm">{account}</bdi>}
      <span className="block text-xs text-ink-3">{t(changeReach(permission.changes.list, permission.reach === "everywhere"))}</span>
    </span>
  );
  return (
    <span className="block min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">
      <strong className="block font-semibold"><bdi>{provider}</bdi>{model && <> / <bdi>{model}</bdi></>}</strong>
      <span className="block text-sm text-ink-2">{permissionPurpose(t, purpose)} · {permissionContent(t, permission)}</span>
      {account && <bdi className="block text-sm">{account}</bdi>}
      {permission.detail && <bdi className="mt-1 block text-xs text-ink-2">{permission.detail}</bdi>}
      {(task || !permission.reach) && <span className="block text-xs text-ink-3">{task === "today" ? t("dispatch.today")
        : task ? t("dispatch.task", { task: name ? name + " (" + task + ")" : task }) : t("dispatch.interactive")}</span>}
    </span>
  );
}

/** Each signed request withdraws one stored row. Keep going, so one stale row cannot leave the others in place. */
export async function revokePermissions(rows: readonly DispatchPermission[]): Promise<boolean> {
  let complete = true;
  for (const row of rows) await api.decideDispatch(row, "revoke").catch(() => { complete = false; });
  return complete;
}

function PermissionReview({ permission }: { permission: DispatchPermission }) {
  const t = useT();
  const [always, setAlways] = useState(false);
  const [busy, setBusy] = useState(false);
  const elsewhere = permission.computer && !isOnHost();
  const decide = async (button: HTMLElement, action: DispatchChoice) => {
    // The next card can appear under the same pointer. A double click answers only the first one.
    if (busy || !acceptDecisionClick(button, permission.id)) return;
    setBusy(true);
    try {
      await api.decideDispatch(permission, action);
      // A delayed or disconnected event stream must never leave a decided card actionable.
      useApp.setState(s => s.pendingPermission?.id === permission.id
        ? { pendingPermission: null, permissionRevision: (s.permissionRevision ?? 0) + 1 } : s);
      if (action === "always") useApp.getState().toast(t("parts.permission.saved"), "ok");
    } catch {
      useApp.getState().toast(t("dispatch.failed"), "bad");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div data-hands="" className={permission.chatId ? "w-full" : "mx-auto w-full max-w-[46rem] shrink-0 p-2 sm:px-6"}>
      <Card data-pending-review={permission.id} className={permission.chatId ? "my-2 overflow-hidden border-accent/30" : "flex max-h-[min(80dvh,max(16rem,55dvh))] flex-col overflow-hidden border-accent/30"} role="region" aria-label={t("dispatch.ask")}>
        <div className="min-h-0 space-y-2 overflow-y-auto px-4 py-3 text-sm">
          <h2 className="font-semibold" role="status">{t("dispatch.ask")}</h2>
          <PermissionScope permission={permission} />
          {elsewhere && <p className="text-ink-2">{t("dispatch.onComputer")}</p>}
        </div>
        <div className="flex shrink-0 flex-wrap gap-2 border-t border-line bg-sunken/50 px-4 py-2">
          {(!permission.onceOnly || permission.changes) && <div className="w-full">
            <RememberPermission label={permissionRememberLabel(t, permission)}
              note={permission.changes && <ChangeList changes={permission.changes} scheduled={permission.reach === "everywhere"} />} checked={always} onChange={setAlways} disabled={busy} />
          </div>}
          {!elsewhere && <Button variant="primary" className="h-auto! min-h-10 max-w-full py-2 whitespace-normal!" disabled={busy} onClick={event => void decide(event.currentTarget, always ? "always" : "once")}>
            {t(always ? "disclosure.policy.allow" : "web.permissions.once")}
          </Button>}
          <Button variant="ghost" disabled={busy} onClick={event => void decide(event.currentTarget, "deny")}>{t("web.policy.deny")}</Button>
        </div>
      </Card>
    </div>
  );
}

export function PendingPermission({ chatId }: { chatId?: string }) {
  const pending = useApp(s => s.pendingPermission?.chatId === chatId ? s.pendingPermission : null);
  const t = useT();
  // Only the tab that started Live Desktop has the details, and only its answer counts.
  const own = useLivePermission(pending?.hidden && pending.id);
  const review = pending?.hidden ? own : pending;
  if (review) return <PermissionReview key={review.id} permission={review} />;
  return pending ? <p role="status" data-pending-review={pending.id} className="my-2 text-sm text-ink-2 [overflow-wrap:anywhere]">{t("voice.liveDesktop.reviewOnHost")}</p> : null;
}
