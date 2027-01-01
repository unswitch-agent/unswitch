import type { AppId } from "@shared/types";
import { api } from "@/lib/api";
import type { MessageKey } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { useDirectAvailability } from "./useDirectSignIn";

/** What may be recommended, and why: it costs nothing, and nobody sits between this computer and the account. CalDAV is left out, because it is harder to set up. */
export const WHY_FIRST: Partial<Record<AppId, MessageKey>> = {
  "imap-mail": "connections.why.imapMail", "mac-calendar": "connections.why.macCalendar", "icloud-calendar": "connections.why.icloudCalendar",
};

/** The apps to offer, best one first. Mac Calendar is only offered where this computer can open it. */
export function useConnectOrder(apps: readonly AppId[]): AppId[] {
  const { available } = useDirectAvailability(apps.includes("mac-calendar"), api.macCalendarStatus, 10_000);
  const linked = useApp(s => s.connections.some(item => item.app === "mac-calendar" && item.state !== "needs-setup"));
  // Until the helper answers, go by the computer, so the list doesn't change under the pointer.
  const mac = linked || (available ?? /Mac/.test(navigator.userAgent));
  return apps.filter(app => app !== "mac-calendar" || mac);
}
