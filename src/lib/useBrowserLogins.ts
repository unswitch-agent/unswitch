import { useEffect, useState } from "react";
import type { BrowserLoginInfo, BrowserSitePermission } from "@shared/browser-navigation";
import type { Chat } from "@shared/types";
import { apiRequest } from "./api";
import { useApp } from "./store";

export async function setBrowserChatTyping(chat: Chat, enabled: boolean, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(12_000);
  const result = await apiRequest<{ ok: boolean }>("PATCH", "/settings/browser-chat-typing",
    { chatId: chat.id, enabled }, signal ? AbortSignal.any([signal, timeout]) : timeout);
  signal?.throwIfAborted();
  if (!result.ok) throw new Error("Browser typing permission was not saved.");
  // A later chat update or deletion can arrive before the PATCH reply.
  const { chats, upsertChat } = useApp.getState();
  if (chats.includes(chat)) upsertChat({ ...chat, browserTypingAllowed: enabled });
}

export async function setBrowserSitePermission(site: BrowserSitePermission, enabled: boolean, signal?: AbortSignal) {
  const before = useApp.getState().settings.browserSitePermissions;
  const { sites } = await apiRequest<{ sites: BrowserSitePermission[] }>("PATCH", "/settings/browser-sites", { ...site, enabled }, signal);
  signal?.throwIfAborted();
  const { settings, set } = useApp.getState();
  // A settings event may have already delivered this edit or a newer revocation.
  if (settings.browserSitePermissions === before) set({ settings: { ...settings, browserSitePermissions: sites } });
}

function useBrowserSettings<T>(path: string) {
  const [revision, setRevision] = useState(0);
  const [data, setData] = useState<T>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    setData(undefined);
    void apiRequest<T>("GET", path, undefined, controller.signal)
      .then(result => { if (!controller.signal.aborted) setData(result); })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [path, revision]);
  return { data, failed, reload: () => setRevision(n => n + 1) };
}

export function useBrowserLogins() {
  const { data, failed, reload } = useBrowserSettings<{ logins: BrowserLoginInfo[] }>("/settings/browser-logins");
  return { rows: data?.logins, failed, reload };
}

export function useBrowserCookies() {
  return useBrowserSettings<{ sites: string[]; scopeId: string | null }>("/settings/browser-cookies");
}
