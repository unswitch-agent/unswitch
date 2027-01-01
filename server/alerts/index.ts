// Notifications for what needs the person. Every paired window hears of each one. The Mac app fetches its own, and shows them
// even without a window. While it can, the windows on that Mac stay quiet. Phones that turned them on get them through the
// push service of their browser, which only the broker writes to (server/broker/web-push.ts).
//
// A device on which Unswitch is in front shows none: its window says so itself (src/lib/alerts.ts). Each window answers anew
// for each notification, and only silence lets one through. So nothing is held back for a window that closed or fell asleep.
import type { AlertKind, AppAlert, NativeAlerts } from "../../shared/alerts.ts";
import { isAlertPath } from "../../shared/alerts.ts";
import { translator } from "../../shared/messages.ts";
import { shouldSuppressNotification } from "../../shared/notification-dedup.ts";
import { getBrokerClient } from "../broker/client.ts";
import { emit, findChat, newId, user } from "../store/db.ts";

/** The Mac app asks again right after each answer, so a longer silence means that it is gone. */
const NATIVE_GONE_MS = 45_000;
/** In this time a window says that it already shows the page, or that it is in front. Longer than a window takes (src/lib/alerts.ts). */
const SEEN_MS = 1_500;
/** Nothing that waited longer than this is still news. */
const STALE_MS = 60_000;
const REPEAT_MS = 10_000;

/** What the Mac app is told: what to show, and whether to ask macOS or to open its settings. */
export interface NativeOrders { alerts: AppAlert[]; ask?: true; settings?: true }

let waiting: { alert: AppAlert; at: number }[] = [];
let recent: { key: string; at: number }[] = [];
let native: { state: NativeAlerts; at: number } | undefined;
let ask = false, settings = false;
const wakes = new Set<() => void>();
/** What the phones hear shortly, unless a window shows it, and the phones in use, which hear nothing. */
const forPhones = new Map<string, { timer: NodeJS.Timeout; inUse: Set<string> }>();
const wake = () => { for (const fn of wakes) fn(); };

export function nativeAlerts(now = Date.now()): NativeAlerts {
  return native && now - native.at < NATIVE_GONE_MS ? native.state : "none";
}

function wanted(userId: string, kind: AlertKind, now: number): boolean {
  if (kind === "test") return true;
  const { settings, today } = user(userId);
  if (settings.alerts === false || (kind === "reply" && settings.alertReplies !== true)) return false;
  return !shouldSuppressNotification({ now, quietHours: today?.settings.quietHours });
}

export function raiseAlert(userId: string, kind: AlertKind, path: string, now = Date.now()): void {
  if (!isAlertPath(path) || !wanted(userId, kind, now)) return;
  // One request can stop at the app and at the vault process, which both say so.
  const key = `${kind}:${path}`;
  recent = recent.filter(item => now - item.at < REPEAT_MS);
  if (kind !== "test" && recent.some(item => item.key === key)) return;
  recent.push({ key, at: now });
  const t = translator(user(userId).settings.locale);
  const alert: AppAlert = { id: newId("alert"), kind, title: t("alert.title"), body: t(`alert.${kind}`), path };
  const shown = nativeAlerts(now) === "on";
  if (shown) {
    waiting = [...waiting, { alert, at: now }].slice(-20);
    wake();
  }
  emit(userId, { type: "alert", alert, native: shown });
  // A test is for the device it was sent from.
  if (kind === "test") return;
  const inUse = new Set<string>();
  const timer = setTimeout(() => {
    forPhones.delete(alert.id);
    void tellPhones(userId, kind, path, { except: [...inUse] }).catch(() => undefined);
  }, SEEN_MS).unref();
  forPhones.set(alert.id, { timer, inUse });
}

/** Tells every phone but those in `except`, or only the one of `session`. "none" when there is none to tell. */
export async function tellPhones(userId: string, kind: AlertKind, path: string, which: { session?: string; except?: string[] }): Promise<"none" | "sent" | "failed"> {
  return getBrokerClient().call("alerts.tellPhones", { kind, path, locale: user(userId).settings.locale, ...which });
}

/** Something in this chat waits for the person. Today says so for its own chats. */
export function alertForChat(userId: string, chatId: string): void {
  if (findChat(user(userId), chatId)?.todayRunId) return;
  raiseAlert(userId, "approval", `/chat/${chatId}`);
}

const keepFromMac = (id: string) => { waiting = waiting.filter(item => item.alert.id !== id); };

/** A window already shows the page, so no device needs to say more. */
export function alertSeen(id: string): void {
  keepFromMac(id);
  clearTimeout(forPhones.get(id)?.timer);
  forPhones.delete(id);
}

/** Unswitch is in front on this device, on another page, and says it there. The other devices still hear of it, because the person may have walked away from this one. */
export function alertHeld(id: string, device: { mac: boolean; session?: string }): void {
  if (device.mac) keepFromMac(id);
  if (device.session) forPhones.get(id)?.inUse.add(device.session);
}

export function orderNative(order: "ask" | "settings"): boolean {
  if (nativeAlerts() === "none") return false;
  if (order === "ask") ask = true; else settings = true;
  wake();
  return true;
}

function due(now: number): NativeOrders | undefined {
  waiting = waiting.filter(item => now - item.at < STALE_MS);
  const alerts = waiting.filter(item => now - item.at >= SEEN_MS).map(item => item.alert);
  if (!alerts.length && !ask && !settings) return undefined;
  waiting = waiting.filter(item => !alerts.includes(item.alert));
  const orders: NativeOrders = { alerts, ...(ask ? { ask: true } : {}), ...(settings ? { settings: true } : {}) };
  ask = settings = false;
  return orders;
}

/** Answers the Mac app as soon as there is something for it, and at the latest after `patience`. */
export async function awaitNativeOrders(state: NativeAlerts, signal: AbortSignal, patience = 20_000): Promise<NativeOrders> {
  native = { state, at: Date.now() };
  if (state !== "on") waiting = [];
  const until = Date.now() + patience;
  while (!signal.aborted) {
    const now = Date.now(), orders = due(now);
    if (orders) return orders;
    if (now >= until) break;
    const next = Math.min(until, ...waiting.map(item => item.at + SEEN_MS));
    await new Promise<void>(resolve => {
      const done = () => { clearTimeout(timer); wakes.delete(done); signal.removeEventListener("abort", done); resolve(); };
      const timer = setTimeout(done, Math.max(1, next - now));
      wakes.add(done);
      signal.addEventListener("abort", done, { once: true });
    });
  }
  return { alerts: [] };
}

/** Tells the window that the Mac app just brought to the front which page to show. */
export function openAlert(userId: string, path: unknown): void {
  if (isAlertPath(path)) emit(userId, { type: "alert.open", path });
}
