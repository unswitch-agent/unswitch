// Notifications outside the Unswitch window. They say that something waits and never what, because a locked screen shows them too.

export const ALERT_KINDS = ["approval", "task", "review", "today", "call", "reply", "test"] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];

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
