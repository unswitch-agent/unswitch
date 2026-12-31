// Notifications in this browser: for paired computers, and for the Mac itself while its app can't show them. Phones show
// them for closed pages too, which takes a push service (phone.ts).
import type { AppAlert } from "@shared/alerts";
import { api } from "./api";
import { BASE } from "./pinned";

/** What this browser lets an open page show. Phones let none. */
export function browserAlerts(): "none" | "ask" | "on" | "off" {
  if (typeof Notification === "undefined" || !window.isSecureContext || window.matchMedia("(pointer: coarse)").matches) return "none";
  return Notification.permission === "granted" ? "on" : Notification.permission === "denied" ? "off" : "ask";
}

const onHost = () => ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname);
const lookingAt = (path: string) => document.visibilityState === "visible" && document.hasFocus() && window.location.pathname === BASE + path;

export function goTo(path: string) {
  if (window.location.pathname === BASE + path) return;
  window.history.pushState({}, "", BASE + path);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

export function showAlert(alert: AppAlert, native: boolean): void {
  if (alert.kind !== "test" && lookingAt(alert.path)) {
    // Neither the Mac app nor a phone needs to show it then.
    void api.alertSeen(alert.id).catch(() => undefined);
    return;
  }
  if ((native && onHost()) || browserAlerts() !== "on") return;
  const show = () => {
    try {
      const shown = new Notification(alert.title, { body: alert.body, tag: alert.id });
      shown.onclick = () => {
        shown.close();
        window.focus();
        goTo(alert.path);
      };
    } catch {
      // The browser can still refuse. What waits is counted in the app too.
    }
  };
  // Every open tab hears of it, and the first one shows it.
  const locks = window.navigator.locks;
  if (!locks) return show();
  void locks.request(`unswitch-alert:${alert.id}`, { ifAvailable: true }, async lock => {
    if (!lock) return;
    show();
    await new Promise(resolve => window.setTimeout(resolve, 5_000));
  }).catch(() => undefined);
}

/** The Mac app brought one window to the front after a click. That one shows the page, and it can get the focus a moment later. */
export function openFromMac(path: string): void {
  if (!onHost()) return;
  if (document.hasFocus()) return goTo(path);
  const focused = () => { window.clearTimeout(timer); goTo(path); };
  const timer = window.setTimeout(() => window.removeEventListener("focus", focused), 2_000);
  window.addEventListener("focus", focused, { once: true });
}
