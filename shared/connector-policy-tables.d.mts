import type { ActionKind, AppId, DirectAppId } from "./types/policy-primitives.ts";

type MailApp = "gmail" | "outlook" | "icloud-mail" | "yahoo-mail" | "proton-mail" | "imap-mail";
type DirectMailApp = "icloud-mail" | "yahoo-mail" | "proton-mail" | "imap-mail";
type CalendarApp = "google-calendar" | "icloud-calendar" | "caldav-calendar";

export const SENSITIVE_CHANGES: {
  readonly calendarPublish: { readonly publishes: true; readonly apps: readonly (CalendarApp | "mac-calendar")[]; readonly kind: "share"; readonly targeted: true };
  readonly calendarPublic: { readonly publishes: true; readonly apps: readonly ["google-calendar"]; readonly kind: "share"; readonly targeted: true };
  readonly calendarInvite: { readonly publishes: true; readonly apps: readonly CalendarApp[]; readonly kind: "invite"; readonly targeted: true };
  readonly calendarPresence: { readonly publishes: true; readonly apps: readonly ["google-calendar"]; readonly kind: "write"; readonly targeted: true };
  readonly calendarGuestEdit: { readonly publishes: true; readonly apps: readonly ["google-calendar"]; readonly kind: "share"; readonly targeted: true };
  readonly calendarUpdate: { readonly publishes: true; readonly apps: readonly ("icloud-calendar" | "caldav-calendar" | "mac-calendar")[]; readonly kind: "write"; readonly targeted: true };
  readonly calendarDelete: { readonly publishes: true; readonly apps: readonly ("icloud-calendar" | "caldav-calendar" | "mac-calendar")[]; readonly kind: "delete"; readonly targeted: true };
  readonly sendMail: { readonly publishes: true; readonly apps: readonly MailApp[]; readonly kind: "send"; readonly targeted: true; readonly targetRequired: true };
  readonly draft: { readonly apps: readonly ("gmail" | "outlook")[]; readonly kind: "write"; readonly targeted: false };
  readonly folderDraft: { readonly publishes: true; readonly apps: readonly DirectMailApp[]; readonly kind: "write"; readonly targeted: true };
  readonly moveMail: { readonly publishes: true; readonly apps: readonly DirectMailApp[]; readonly kind: "share"; readonly targeted: true };
  readonly junkMail: { readonly publishes: true; readonly apps: readonly DirectMailApp[]; readonly kind: "delete"; readonly targeted: true };
  readonly trashMail: { readonly publishes: true; readonly apps: readonly DirectMailApp[]; readonly kind: "delete"; readonly targeted: true };
  readonly deleteMail: { readonly apps: readonly MailApp[]; readonly kind: "delete"; readonly targeted: false };
  readonly labelFilter: { readonly apps: readonly ["gmail"]; readonly kind: "write"; readonly targeted: false };
  readonly shareRead: { readonly publishes: true; readonly apps: readonly ("google-drive" | "onedrive")[]; readonly kind: "share"; readonly targeted: true };
  readonly shareEdit: { readonly publishes: true; readonly apps: readonly ("google-drive" | "onedrive")[]; readonly kind: "share"; readonly targeted: true };
  readonly orgViewLink: { readonly publishes: true; readonly apps: readonly ["onedrive"]; readonly kind: "share"; readonly targeted: true };
  readonly orgEditLink: { readonly publishes: true; readonly apps: readonly ["onedrive"]; readonly kind: "share"; readonly targeted: true };
  readonly publicViewLink: { readonly publishes: true; readonly apps: readonly ["onedrive"]; readonly kind: "share"; readonly targeted: true };
  readonly publicEditLink: { readonly publishes: true; readonly apps: readonly ["onedrive"]; readonly kind: "share"; readonly targeted: true };
  readonly removeContent: { readonly apps: readonly ("google-docs" | "google-slides")[]; readonly kind: "delete"; readonly targeted: true };
  readonly restorePage: { readonly publishes: true; readonly apps: readonly ["notion"]; readonly kind: "share"; readonly targeted: true };
  readonly archivePage: { readonly apps: readonly ["notion"]; readonly kind: "delete"; readonly targeted: true };
};

export const STANDING_GRANT_KINDS: readonly ActionKind[];
export const CALENDAR_INVITE_SENSITIVE_ONLY_APPS: readonly AppId[];
export const VERIFIED_SEARCH_READS_LIST: readonly string[];

export const CATALOG_READ_TOOLS: Record<Exclude<AppId, DirectAppId>, string[]>;
export const CATALOG_ACTIONS: Record<Exclude<AppId, DirectAppId>, Partial<Record<"send" | "share" | "invite" | "change" | "delete", string[]>>>;

export const CLASSIFIER_VERBS: {
  readonly DELETE: readonly string[];
  readonly SEND: readonly string[];
  readonly SHARE: readonly string[];
  readonly SHARE_THING: readonly string[];
  readonly INVITE: readonly string[];
  readonly INVITE_THING: readonly string[];
  readonly READ: readonly string[];
  readonly CHANGE: readonly string[];
  readonly LASTING: readonly string[];
  readonly JOINERS: readonly string[];
};
