export const calendarWatchApps = ["caldav-calendar", "icloud-calendar", "mac-calendar", "google-calendar", "outlook"];
export const mailWatchApps = ["icloud-mail", "imap-mail", "yahoo-mail", "proton-mail", "gmail", "outlook"];

export function hostedWatch(app: string) {
  return app === "gmail" || app === "google-calendar" || app === "outlook";
}
