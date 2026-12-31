// What a phone keeps running for Unswitch while no page is open: public/phone-worker.js, and the notifications that reach it
// through the push service of its browser. The server sends them, see server/broker/web-push.ts.
import { useEffect } from "react";
import { type AlertsHere, isAlertPath, isPushAddress } from "@shared/alerts";
import { pinBase, SHARE_PIN } from "@shared/pins";
import { deviceOf } from "@/features/pin/device";
import { goTo } from "./alerts";
import { api } from "./api";
import { t } from "./i18n";
import { BASE } from "./pinned";

export const isPhone = (): boolean => window.matchMedia("(pointer: coarse)").matches;
const canPush = () => window.isSecureContext && "serviceWorker" in navigator && "PushManager" in window && typeof Notification !== "undefined";
const isInstalled = () => window.matchMedia("(display-mode: standalone)").matches;

/** What this phone allows and wants. Safari has notifications only for what is on the Home Screen, so "ios" says to put it there. */
export function phoneState(phone: AlertsHere["phone"]): "none" | "ios" | "ask" | "on" | "off" {
  if (!canPush()) return deviceOf(navigator).system === "ios" && !isInstalled() ? "ios" : "none";
  return Notification.permission === "denied" ? "off" : Notification.permission === "granted" && phone !== "off" ? "on" : "ask";
}

/** It belongs to Start, wherever it is asked for. See the worker for why. */
export async function phoneWorker(): Promise<ServiceWorkerRegistration> {
  const found = await navigator.serviceWorker.register("/phone-worker.js", { scope: `${pinBase(SHARE_PIN)}/` });
  const starting = found.active ? null : found.installing ?? found.waiting;
  if (starting) await new Promise<void>((resolve, reject) => {
    const look = () => {
      if (starting.state === "activated") resolve();
      if (starting.state === "redundant") reject(new Error(t("settings.alerts.phone.failed")));
    };
    starting.addEventListener("statechange", look);
    look();
  });
  return found;
}

const encoded = (bytes: ArrayBuffer | null | undefined) =>
  bytes ? btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "") : "";
const decoded = (text: string) => Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), letter => letter.charCodeAt(0));

/** Gets an address from the browser's push service and hands it to the server. `anew` when the last one stopped working. */
async function subscribe(key: string, anew: boolean): Promise<void> {
  const { pushManager } = await phoneWorker(), old = await pushManager.getSubscription();
  const keep = old && !anew && encoded(old.options.applicationServerKey) === key;
  if (old && !keep) await old.unsubscribe();
  const { endpoint, keys } = (keep ? old : await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: decoded(key) })).toJSON();
  if (!isPushAddress(endpoint) || !keys?.p256dh || !keys.auth) throw new Error();
  await api.phoneAlerts({ endpoint, p256dh: keys.p256dh, auth: keys.auth, base: BASE });
}

export async function turnOnPhone(): Promise<void> {
  // First of all, because Safari only asks right after a press.
  if (await Notification.requestPermission() !== "granted") return;
  const { phone, key } = await api.alerts();
  try {
    await subscribe(key, phone === "renew");
  } catch {
    throw new Error(t("settings.alerts.phone.failed"));
  }
}

export async function turnOffPhone(): Promise<void> {
  await api.phoneAlerts(null);
  // The server sends nothing from here on. The browser's own address is only tidied up.
  const found = await navigator.serviceWorker.getRegistration(`${pinBase(SHARE_PIN)}/`);
  await (await found?.pushManager.getSubscription())?.unsubscribe().catch(() => false);
}

/** Push services give up addresses now and then, and only an open page can hand over a new one. */
export async function renewPhone(): Promise<void> {
  if (!canPush() || Notification.permission !== "granted") return;
  const { phone, key, base } = await api.alerts();
  if (phone === "off") return;
  const found = await navigator.serviceWorker.getRegistration(`${pinBase(SHARE_PIN)}/`), old = await found?.pushManager.getSubscription();
  // Whoever installed the app after turning them on wants them to open there.
  if (phone === "renew" || !old || encoded(old.options.applicationServerKey) !== key || (BASE && BASE !== base)) await subscribe(key, phone === "renew");
}

/** Keeps the address of this phone current, and opens the page of a notification that was pressed. */
export function usePhone(): void {
  useEffect(() => {
    if (!isPhone() || !("serviceWorker" in navigator)) return;
    const { serviceWorker } = navigator;
    const pressed = ({ data }: MessageEvent) => { if (data?.type === "unswitch.open" && isAlertPath(data.path)) goTo(data.path); };
    serviceWorker.addEventListener("message", pressed);
    // Settings shows when it didn't work, and the next start tries again.
    void renewPhone().catch(() => undefined);
    return () => serviceWorker.removeEventListener("message", pressed);
  }, []);
}
