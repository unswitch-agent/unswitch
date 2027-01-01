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
const inFront = () => document.visibilityState === "visible" && document.hasFocus();

export function goTo(path: string) {
  if (window.location.pathname === BASE + path) return;
  window.history.pushState({}, "", BASE + path);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

/** How long the other windows wait for the one in front. The server waits a little longer for the same (server/alerts/index.ts). */
const FRONT_MS = 1_000;
/** How long a window keeps a notification to itself. Browsers wake a window in the background late. */
const TAKEN_MS = 5_000;

/** Whether the person is in this window, or comes to it in a moment. Nothing about this is kept, so no window that closed still counts. */
function comesToFront(): Promise<boolean> {
  return new Promise(resolve => {
    if (inFront()) return resolve(true);
    const done = (front: boolean) => { window.clearTimeout(timer); window.removeEventListener("focus", focused); resolve(front); };
    const focused = () => { if (inFront()) done(true); };
    const timer = window.setTimeout(() => done(inFront()), FRONT_MS);
    window.addEventListener("focus", focused);
  });
}

/** Every open window of this browser hears of a notification, and only the first one takes it. That is the one in front, if there is one. */
async function takeFirst(id: string, run: () => void): Promise<void> {
  const locks = window.navigator.locks;
  let taken = false;
  const take = () => { taken = true; run(); };
  if (!locks) return take();
  await locks.request(`unswitch-alert:${id}`, { ifAvailable: true }, async lock => {
    if (!lock) return;
    take();
    await new Promise(resolve => window.setTimeout(resolve, TAKEN_MS));
  }).catch(() => { if (!taken) take(); });
}

/** Shows a notification, but only while the person is not in Unswitch. A window in front says it itself: `say` gets the words, and what opens the page. */
export async function showAlert(alert: AppAlert, native: boolean, say: (text: string, open: () => void) => void): Promise<void> {
  const byMac = native && onHost();
  // Whoever sends a test is in this window, and wants to see one.
  const front = alert.kind !== "test" && await comesToFront();
  if (!front) {
    if (byMac || browserAlerts() !== "on") return;
    return takeFirst(alert.id, () => notify(alert));
  }
  const shown = window.location.pathname === BASE + alert.path;
  void api.answerAlert(alert.id, shown ? "seen" : "held").catch(() => undefined);
  await takeFirst(alert.id, () => {
    // A device that shows no notifications has nothing to make up for.
    if (!shown && (byMac || globalThis.Notification?.permission === "granted")) say(alert.body, () => goTo(alert.path));
  });
}

function notify(alert: AppAlert): void {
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
}

/** The Mac app brought one window to the front after a click. That one shows the page, and it can get the focus a moment later. */
export function openFromMac(path: string): void {
  if (!onHost()) return;
  if (document.hasFocus()) return goTo(path);
  const focused = () => { window.clearTimeout(timer); goTo(path); };
  const timer = window.setTimeout(() => window.removeEventListener("focus", focused), 2_000);
  window.addEventListener("focus", focused, { once: true });
}
