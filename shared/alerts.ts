// Notifications outside the Unswitch window. They say that something waits and never what, because a locked screen shows them too.
import { pinBase, pinIn } from "./pins.ts";

export const ALERT_KINDS = ["approval", "task", "review", "today", "call", "reply", "test"] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];
export const isAlertKind = (kind: unknown): kind is AlertKind => ALERT_KINDS.some(known => known === kind);

export interface AppAlert {
  id: string;
  kind: AlertKind;
  title: string;
  body: string;
  /** The page that a click opens. */
  path: string;
}

/** What macOS lets the Unswitch app show. "none" is anything but a running Mac app that can ask, also when macOS refuses to show its prompt. */
export type NativeAlerts = "none" | "ask" | "on" | "off";

/** The only pages that a notification opens. The Mac app checks the same (LauncherProof.swift). */
export const isAlertPath = (path: unknown): path is string =>
  typeof path === "string" && /^\/(?:chat\/[A-Za-z0-9_-]{1,80}|today|schedules|settings)$/.test(path);

/**
 * Where a phone gets notifications while Unswitch is closed there. Its browser gives out an address at the push service of
 * its maker, and the keys to write something that only this browser can read. See server/broker/web-push.ts.
 */
export interface PhonePush {
  endpoint: string;
  p256dh: string;
  auth: string;
  /** What the addresses of the app begin with that turned them on, `/app/start` for example, or nothing in a browser tab. */
  base: string;
}

/** "renew" is a phone whose address stopped working. It gives a new one the next time Unswitch is open there. */
export type PhoneAlerts = "off" | "on" | "renew";

/** What stands for this device: the Mac app's part on that Mac, and what this phone handed over. `key` is who it hears from. */
export interface AlertsHere { native: NativeAlerts; phone: PhoneAlerts; base: string; key: string }

/** The only push services Unswitch sends to: those of Chrome and its relatives, Firefox, and Safari. */
export function isPushAddress(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2_048) return false;
  const url = URL.canParse(value) ? new URL(value) : undefined;
  return url?.href === value && url.protocol === "https:" && !url.port && !url.username && !url.password && !url.hash &&
    (url.hostname === "fcm.googleapis.com" || url.hostname === "updates.push.services.mozilla.com" || url.hostname.endsWith(".push.apple.com"));
}

export function isPinnedBase(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const pin = pinIn(value);
  return value === (pin ? pinBase(pin) : "");
}
