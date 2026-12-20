import { BROWSER_SITE_PERMISSIONS, browserAddress, isBrowserSitePermissionKind, type BrowserLoginInfo, type BrowserSitePermission } from "@shared/browser-navigation";
import type { Chat } from "@shared/types";
import { Cookie, Globe, KeyRound, MessageSquare, Plus } from "lucide-react";
import { useState } from "react";
import { Button, Card, Modal, Notice, SectionTitle, Select, TextInput } from "@/design/ui";
import { consentControlId } from "@/features/connections/consentControls";
import { apiRequest } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { setBrowserChatTyping, setBrowserSitePermission, useBrowserCookies, useBrowserLogins } from "@/lib/useBrowserLogins";
import { Section } from "./SectionFrame";

function SitePermissions() {
  const t = useT();
  const sites = useApp(s => s.settings.browserSitePermissions) ?? [];
  const [address, setAddress] = useState("");
  const [permission, setPermission] = useState<BrowserSitePermission["permission"]>("access");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const origin = browserAddress(address)?.origin;

  const saved = (kind: BrowserSitePermission["permission"]) => sites.some(site => site.origin === origin && site.permission === kind);
  const duplicate = saved(permission);
  const covered = permission === "typing" && saved("actions");

  async function change(site: BrowserSitePermission, enabled: boolean) {
    setBusy(true);
    setFailed(false);
    try {
      await setBrowserSitePermission(site, enabled);
      if (enabled) setAddress("");
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Card className="space-y-3 p-4 sm:p-5" data-consent-control={consentControlId("browser-site")}>
      <SectionTitle hint={t("browser.site.hint")}>{t("browser.site.permissions")}</SectionTitle>
      <form className="space-y-2" onSubmit={e => {
        e.preventDefault();
        if (duplicate) return;
        if (origin && !busy) void change({ origin, permission }, true);
        else setFailed(true);
      }}>
        <div className="flex flex-wrap gap-2">
          <TextInput aria-label={t("browser.navigation.address")} placeholder="https://example.com" required
            className="min-w-0 flex-[2_1_13rem]" inputMode="url" spellCheck={false} autoCapitalize="none"
            value={address} onChange={e => { setAddress(e.target.value); setFailed(false); }} />
          <Select aria-label={t("browser.site.permissions")} value={permission} className="min-w-0 flex-[1_1_15rem]"
            onChange={value => { if (isBrowserSitePermissionKind(value)) setPermission(value); }}>
            {BROWSER_SITE_PERMISSIONS.map(kind => <option key={kind} value={kind}>{t(`browser.site.${kind}`)}</option>)}
          </Select>
          <Button type="submit" variant="primary" disabled={busy || !origin || duplicate}><Plus className="size-4" />{t("common.add")}</Button>
        </div>
        <p className="text-xs text-ink-2 [overflow-wrap:anywhere]">
          {address && !origin ? t("browser.navigation.invalid") :
            duplicate ? t("browser.site.duplicate") : covered ? t("browser.site.typingCovered") :
            t(`browser.site.${permission}Hint`, { site: origin ?? t("browser.site.thisSite") })}
        </p>
      </form>
      {failed && <Notice tone="bad">{t("browser.site.error")}</Notice>}
      {!sites.length && <p className="text-sm text-ink-3">{t("browser.site.empty")}</p>}
      {sites.map((site, index) => (
        <div key={site.origin + site.permission} className="flex flex-wrap items-center gap-3 border-t border-line pt-3">
          <Globe className="size-4 text-ink-3" aria-hidden />
          <div id={`browser-site-${index}`} className="min-w-0 flex-1 text-sm [overflow-wrap:anywhere]">
            <bdi className="font-medium">{site.origin}</bdi>
            <p className="text-xs text-ink-2">{t(`browser.site.${site.permission}`)}</p>
            {site.permission === "typing" && sites.some(other => other.origin === site.origin && other.permission === "actions") &&
              <p className="text-xs text-ink-3">{t("browser.site.typingOverlap")}</p>}
          </div>
          <Button size="sm" aria-describedby={`browser-site-${index}`} disabled={busy} onClick={() => void change(site, false)}>{t("common.remove")}</Button>
        </div>
      ))}
    </Card>
  );
}

function ChatTypingPermissions() {
  const t = useT();
  const chats = useApp(s => s.chats);
  const grants = chats.filter(chat => chat.browserTypingAllowed === true);
  const [removing, setRemoving] = useState<string>();
  const [failed, setFailed] = useState<string>();
  // A failed save can still revoke access in memory. Keep a retry available
  // without listing that chat as having an active grant.
  const retry = chats.find(chat => chat.id === failed && !chat.browserTypingAllowed);
  if (!grants.length && !retry) return null;

  async function revoke(chat: Chat) {
    setRemoving(chat.id);
    try {
      await setBrowserChatTyping(chat, false);
      setFailed(undefined);
    } catch {
      setFailed(chat.id);
    } finally {
      setRemoving(undefined);
    }
  }

  return (
    <Card className="space-y-3 p-4 sm:p-5" data-consent-control={consentControlId("browser-typing-chat")}>
      <SectionTitle hint={!!grants.length && t("browser.chatTyping.info")}>{t("browser.chatTyping.title")}</SectionTitle>
      {retry && (
        <Notice tone="bad" title={<bdi className="[overflow-wrap:anywhere]">{retry.title || t("nav.newChat")}</bdi>}>
          <p className="mb-2">{t("settings.saveFailed")}</p>
          <Button size="sm" disabled={!!removing} loading={removing === retry.id}
            onClick={() => void revoke(retry)}>{t("common.tryAgain")}</Button>
        </Notice>
      )}
      <ul className="space-y-3">
        {grants.map(chat => (
          <li key={chat.id} className="flex flex-wrap items-center gap-2 border-t border-line pt-3">
            <div className="flex min-w-0 flex-[1_1_9rem] items-start gap-2 text-sm font-medium">
              <MessageSquare className="mt-0.5 size-4 shrink-0 text-ink-3" aria-hidden />
              <bdi id={`browser-typing-${chat.id}`} className="min-w-0 [overflow-wrap:anywhere]">{chat.title || t("nav.newChat")}</bdi>
            </div>
            <Button size="sm" aria-describedby={`browser-typing-${chat.id}`} loading={removing === chat.id}
              disabled={!!removing} onClick={() => void revoke(chat)}>{t("common.remove")}</Button>
            {failed === chat.id && <Notice tone="bad" className="basis-full">{t("browser.chatTyping.error")}</Notice>}
          </li>
        ))}
      </ul>
    </Card>
  );
}

type LoginEditor = { action: "save"; row?: BrowserLoginInfo } | { action: "delete"; row: BrowserLoginInfo };

function SavedLogins() {
  const t = useT();
  const { rows, failed, reload } = useBrowserLogins();
  const [editor, setEditor] = useState<LoginEditor>();
  const [address, setAddress] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const origin = browserAddress(address)?.origin;
  const valid = origin?.startsWith("https://");
  const open = (next: LoginEditor) => {
    setAddress(next.row?.origin ?? "");
    setError(false);
    setEditor(next);
  };
  const submit = async (form: HTMLFormElement) => {
    if (!editor || busy || !valid) return;
    const fields = new FormData(form);
    setBusy(true);
    setError(false);
    try {
      await apiRequest("POST", "/settings/browser-logins", { origin, action: editor.action, id: editor.row?.id,
        ...(editor.action === "save" ? { username: fields.get("username"), password: fields.get("password") } : {}) });
      form.reset();
      setEditor(undefined);
      reload();
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card className="space-y-3 p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-[1_1_15rem]">
          <SectionTitle hint={t("browser.login.hint")}>{t("browser.login.title")}</SectionTitle>
        </div>
        <Button size="sm" onClick={() => open({ action: "save" })}><Plus className="size-4" />{t("browser.login.add")}</Button>
      </div>
      {failed ? <Button onClick={reload}>{t("browser.settings.refresh")}</Button> :
        !rows?.length && <p className="text-sm text-ink-3">{t(rows ? "browser.login.empty" : "common.loading")}</p>}
      {rows?.map(row => (
        <div key={row.id} className="flex flex-wrap items-center gap-2 border-t border-line pt-3">
          <KeyRound className="size-4 text-ink-3" aria-hidden />
          <div className="min-w-0 flex-[1_1_12rem] text-sm [overflow-wrap:anywhere]">
            <bdi className="font-medium">{row.origin}</bdi>
            <p className="text-ink-2"><bdi>{row.username}</bdi></p>
          </div>
          <Button size="sm" onClick={() => open({ action: "save", row })}>{t("common.edit")}</Button>
          <Button size="sm" variant="ghost" onClick={() => open({ action: "delete", row })}>{t("common.delete")}</Button>
        </div>
      ))}
      {editor && (
        <Modal open onOpenChange={show => { if (!show && !busy) setEditor(undefined); }} size="sm"
          title={t(editor.action === "delete" ? "browser.login.delete" : editor.row ? "browser.login.edit" : "browser.login.add")}>
          <form autoComplete="off" className="space-y-3 text-sm" onSubmit={e => { e.preventDefault(); void submit(e.currentTarget); }}>
            {editor.action === "delete" ? (
              <p className="[overflow-wrap:anywhere]"><bdi>{editor.row.origin}</bdi><br /><bdi>{editor.row.username}</bdi></p>
            ) : (
              <>
                <label className="block">{t("browser.login.site")}
                  <TextInput value={address} readOnly={!!editor.row} required inputMode="url" spellCheck={false} autoCapitalize="none"
                    onChange={e => setAddress(e.target.value)} placeholder="https://example.com" />
                </label>
                {address && <p className="text-xs text-ink-2 [overflow-wrap:anywhere]">{valid ? origin : t("browser.login.https")}</p>}
                <label className="block">{t("browser.login.username")}
                  <TextInput name="username" required autoComplete="off" maxLength={320} defaultValue={editor.row?.username} spellCheck={false} autoCapitalize="none" />
                </label>
                <label className="block">{t(editor.row ? "browser.login.replace" : "browser.login.password")}
                  <TextInput name="password" type="password" autoComplete="new-password" required maxLength={4096} />
                </label>
              </>
            )}
            {error && <Notice tone="bad">{t("browser.login.error")}</Notice>}
            <div className="flex flex-wrap justify-end gap-2">
              <Button disabled={busy} onClick={() => setEditor(undefined)}>{t("common.cancel")}</Button>
              <Button type="submit" variant={editor.action === "delete" ? "danger" : "primary"} loading={busy} disabled={!valid}>
                {t(editor.action === "delete" ? "common.delete" : "common.save")}
              </Button>
            </div>
          </form>
        </Modal>
      )}
    </Card>
  );
}

function SavedCookies() {
  const t = useT();
  const { data, failed, reload } = useBrowserCookies();
  const [target, setTarget] = useState<string | null>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  async function clear() {
    if (target === undefined || busy || !data) return;
    setBusy(true);
    try {
      if (data.scopeId) await apiRequest("POST", "/plugins/browser/stop", { scopeId: data.scopeId });
      await apiRequest("POST", "/settings/browser-cookies", { action: "clear", site: target });
      setTarget(undefined);
      reload();
    } catch {
      setTarget(undefined);
      setError(true);
      reload();
    } finally {
      setBusy(false);
    }
  }
  return (
    <Card className="space-y-3 p-4 sm:p-5">
      <SectionTitle hint={t("browser.cookies.hint")}>{t("browser.cookies.title")}</SectionTitle>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" onClick={() => { setError(false); reload(); }}>{t("browser.settings.refresh")}</Button>
        {data && (data.sites.length > 0 || data.scopeId) && (
          <Button size="sm" onClick={() => { setError(false); setTarget(null); }}>{t("browser.cookies.all")}</Button>
        )}
      </div>
      {(failed || error) && <Notice tone="bad">{t("browser.cookies.error")}</Notice>}
      {!failed && !data?.sites.length && <p className="text-sm text-ink-3">{t(data ? "browser.cookies.empty" : "common.loading")}</p>}
      {data?.sites.map(site => (
        <div key={site} className="flex flex-wrap items-center gap-2 border-t border-line pt-3">
          <Cookie className="size-4 text-ink-3" aria-hidden />
          <bdi className="min-w-0 flex-1 text-sm font-medium [overflow-wrap:anywhere]">{site}</bdi>
          <Button size="sm" onClick={() => { setError(false); setTarget(site); }}>{t("browser.cookies.clear")}</Button>
        </div>
      ))}
      {target !== undefined && data && (
        <Modal open onOpenChange={show => { if (!show && !busy) setTarget(undefined); }} size="sm"
          title={t(target ? "browser.cookies.clear" : "browser.cookies.all")}>
          <div className="space-y-3 text-sm">
            {target && <bdi className="block font-medium [overflow-wrap:anywhere]">{target}</bdi>}
            <p>{t("browser.cookies.confirm")}</p>
            {data.scopeId && <Notice tone="warn">{t("browser.cookies.stopHint")}</Notice>}
            <div className="flex flex-wrap justify-end gap-2">
              <Button disabled={busy} onClick={() => setTarget(undefined)}>{t("common.cancel")}</Button>
              <Button variant="danger" loading={busy} onClick={() => void clear()}>
                {t(data.scopeId ? "browser.cookies.stopClear" : "browser.cookies.clear")}
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </Card>
  );
}

export function BrowserSection() {
  const t = useT();
  return (
    <Section title={t("browser.site.title")} description={t("browser.site.description")}>
      <SitePermissions />
      <ChatTypingPermissions />
      <SavedCookies />
      <SavedLogins />
    </Section>
  );
}
