// The rules belong to the installed connector. The identifier is persisted when a
// person removes one, so an ordinary account refresh or app update keeps that choice.
import type { Connection } from "./types/connections.ts";
import type { AppId, WebRule } from "./types/policy-primitives.ts";

export type { WebRule };

export const connectorWebTargets = {
  gmail: ["mail.google.com", "gmail.com", "*.gmail.com", "gmail.googleapis.com", "content.googleapis.com/gmail", "www.googleapis.com/gmail", "www.googleapis.com/upload/gmail", "www.googleapis.com/batch"],
  "google-calendar": ["calendar.google.com", "calendar.googleapis.com", "content.googleapis.com/calendar", "www.google.com/calendar", "www.googleapis.com/calendar", "www.googleapis.com/batch"],
  "google-docs": ["docs.google.com/document", "docs.googleapis.com", "content.googleapis.com/docs", "www.googleapis.com/batch"],
  "google-slides": ["docs.google.com/presentation", "slides.google.com", "slides.googleapis.com", "content.googleapis.com/slides", "www.googleapis.com/batch"],
  "google-sheets": ["docs.google.com/spreadsheets", "sheets.google.com", "sheets.googleapis.com", "content.googleapis.com/sheets", "www.googleapis.com/batch"],
  "google-drive": ["drive.google.com", "drive.googleapis.com", "docs.google.com/uc", "drive.usercontent.google.com", "content.googleapis.com/drive", "*.googleusercontent.com", "www.googleapis.com/drive", "www.googleapis.com/upload/drive", "www.googleapis.com/download/drive", "www.googleapis.com/batch"],
  slack: ["*.slack.com", "*.slack-files.com", "*.slack-edge.com"],
  "google-meet": ["meet.google.com", "meet.googleapis.com", "content.googleapis.com/meet", "www.googleapis.com/batch"],
  "microsoft-teams": ["*.teams.microsoft.com", "*.teams.live.com", "*.teams.cloud.microsoft", "graph.microsoft.com/**/teams", "graph.microsoft.com/**/joinedTeams", "graph.microsoft.com/**/chats", "graph.microsoft.com/**/onlineMeetings", "graph.microsoft.com/**/messages", "graph.microsoft.com/**/$batch"],
  zoom: ["*.zoom.us", "*.zoom.com", "*.zoomgov.com"],
  notion: ["*.notion.so", "*.notion.site", "api.notion.com"],
  outlook: ["outlook.live.com", "outlook.office.com", "outlook.office365.com", "outlook.cloud.microsoft", "graph.microsoft.com/**/messages", "graph.microsoft.com/**/mailFolders", "graph.microsoft.com/**/sendMail", "graph.microsoft.com/**/mailboxSettings", "graph.microsoft.com/**/events", "graph.microsoft.com/**/calendar", "graph.microsoft.com/**/calendars", "graph.microsoft.com/**/calendarView", "graph.microsoft.com/**/findMeetingTimes", "graph.microsoft.com/**/getSchedule", "graph.microsoft.com/**/contacts", "graph.microsoft.com/**/contactFolders", "graph.microsoft.com/**/todo", "graph.microsoft.com/**/onenote", "graph.microsoft.com/**/$batch"],
  onedrive: ["onedrive.live.com", "1drv.ms", "*.sharepoint.com", "api.onedrive.com", "graph.microsoft.com/**/drive", "graph.microsoft.com/**/drives", "graph.microsoft.com/**/shares", "graph.microsoft.com/**/sites", "graph.microsoft.com/**/onenote", "graph.microsoft.com/**/$batch"],
  "imap-mail": ["imap.gmail.com", "smtp.gmail.com", "outlook.office365.com", "smtp-mail.outlook.com", "smtp.office365.com"],
  "caldav-calendar": [],
  "mac-calendar": [],
  dropbox: ["dropbox.com", "*.dropbox.com", "*.dropboxapi.com", "*.dropboxusercontent.com"],
  "icloud-mail": ["www.icloud.com/mail", "imap.mail.me.com", "smtp.mail.me.com", "*.mail.icloud.com", "p*-mailws.icloud.com"],
  "icloud-calendar": ["www.icloud.com/calendar", "caldav.icloud.com", "*.caldav.icloud.com", "p*-caldav.icloud.com"],
  "icloud-drive": ["www.icloud.com/iclouddrive", "www.icloud.com/drive", "*.icloud-content.com", "p*-content.icloud.com"],
  "proton-mail": ["mail.proton.me", "mail.protonmail.com", "mail-api.proton.me", "proton.me/mail", "api.protonmail.ch", "api.proton.me/mail"],
  "yahoo-mail": ["mail.yahoo.com", "*.mail.yahoo.com", "mail.yahoo.co.jp"],
} satisfies Record<AppId, string[]>;

export function installedWebConnectors(connections: Connection[]) {
  return connections.filter(c => !c.uninstalled && (c.webProtectionInstalled || c.state === "ready" || c.state === "disabled"));
}

export function installedWebTargets(connections: Connection[]) {
  return installedWebConnectors(connections).flatMap(c => connectorWebTargets[c.app].map(target => ({ app: c.app, name: c.name, target })));
}
