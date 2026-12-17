import { translator } from "../../../shared/messages.ts";
import { notionPropertyEffect } from "./parameters.ts";
import { documentBatchPolicy } from "./document-contract.ts";
import { inspectSheetValues, type SheetCellIssue } from "./sheets-formula.ts";
import type { AppId, DirectAppId, ActionKind } from "../../../shared/types.ts";

/**
 * Composio's own control tools (remote shell and workbench, batch execution, connection
 * management, tool search). The assistant is offered a fixed few of them directly; none may run
 * as a step inside a batch, where it would be reviewed as if it were an ordinary app action.
 */
export function isComposioControlSlug(slug: string): boolean {
  const upper = slug.toUpperCase();
  if (!upper.startsWith("COMPOSIO_")) return false;
  return upper === "COMPOSIO_SEARCH_TOOLS" || !upper.startsWith("COMPOSIO_SEARCH_");
}

// These names and examples ship with the runtime. Nothing here comes from chat content.
export const readTools: Partial<Record<AppId, string[]>> = {
  gmail: ["GMAIL_FETCH_EMAILS", "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", "GMAIL_GET_ATTACHMENT", "GMAIL_FETCH_MESSAGE_BY_THREAD_ID",
    "GMAIL_LIST_THREADS", "GMAIL_GET_DRAFT", "GMAIL_LIST_DRAFTS", "GMAIL_LIST_LABELS", "GMAIL_GET_LABEL",
    "GMAIL_LIST_MESSAGES", "GMAIL_LIST_FILTERS", "GMAIL_GET_FILTER", "GMAIL_LIST_SEND_AS", "GMAIL_GET_PROFILE", "GMAIL_GET_CONTACTS"],
  outlook: ["OUTLOOK_LIST_OUTLOOK_ATTACHMENTS", "OUTLOOK_LIST_MESSAGES", "OUTLOOK_GET_MESSAGE", "OUTLOOK_SEARCH_MESSAGES", "OUTLOOK_SEARCH_EVENTS",
    "OUTLOOK_OUTLOOK_LIST_MESSAGES", "OUTLOOK_LIST_EVENTS", "OUTLOOK_LIST_CALENDARS", "OUTLOOK_LIST_MAIL_FOLDERS",
    "OUTLOOK_LIST_MAIL_FOLDER_MESSAGES", "OUTLOOK_GET_USER_CALENDAR_EVENT", "OUTLOOK_GET_SCHEDULE"],
  slack: ["SLACK_FETCH_CONVERSATION_HISTORY", "SLACK_LIST_CONVERSATIONS", "SLACK_SEARCH_MESSAGES", "SLACK_LIST_UNREAD_CHANNEL_MESSAGES",
    "SLACK_LIST_ALL_CHANNELS", "SLACK_LIST_ALL_SLACK_TEAM_CHANNELS_WITH_VARIOUS_FILTERS"],
  "google-meet": ["GOOGLEMEET_GET_MEET", "GOOGLEMEET_LIST_CONFERENCE_RECORDS", "GOOGLEMEET_GET_CONFERENCE_RECORD_BY_NAME",
    "GOOGLEMEET_LIST_PARTICIPANTS", "GOOGLEMEET_LIST_RECORDINGS", "GOOGLEMEET_GET_TRANSCRIPTS_BY_CONFERENCE_RECORD_ID",
    "GOOGLEMEET_LIST_TRANSCRIPT_ENTRIES"],
  "microsoft-teams": ["MICROSOFT_TEAMS_SEARCH_MESSAGES", "MICROSOFT_TEAMS_CHATS_GET_ALL_CHATS", "MICROSOFT_TEAMS_LIST_USER_CHAT_MESSAGES",
    "MICROSOFT_TEAMS_GET_CHAT_MESSAGE", "MICROSOFT_TEAMS_LIST_USER_JOINED_TEAMS", "MICROSOFT_TEAMS_TEAMS_LIST_CHANNELS",
    "MICROSOFT_TEAMS_TEAMS_LIST_CHANNEL_MESSAGES", "MICROSOFT_TEAMS_GET_CHANNEL_MESSAGE", "MICROSOFT_TEAMS_LIST_MESSAGE_REPLIES",
    "MICROSOFT_TEAMS_GET_ONLINE_MEETING", "MICROSOFT_TEAMS_LIST_ONLINE_MEETINGS"],
  zoom: ["ZOOM_LIST_MEETINGS", "ZOOM_GET_A_MEETING", "ZOOM_GET_PAST_MEETING_PARTICIPANTS", "ZOOM_LIST_ALL_RECORDINGS"],
  notion: ["NOTION_QUERY_DATABASE", "NOTION_FETCH_BLOCK_CONTENTS", "NOTION_SEARCH_NOTION_PAGE", "NOTION_RETRIEVE_PAGE",
    "NOTION_GET_PAGE_MARKDOWN", "NOTION_FETCH_DATABASE", "NOTION_QUERY_DATA_SOURCE"],
  "google-calendar": ["GOOGLECALENDAR_EVENTS_LIST", "GOOGLECALENDAR_LIST_CALENDARS", "GOOGLECALENDAR_FREE_BUSY_QUERY",
    "GOOGLECALENDAR_EVENTS_GET", "GOOGLECALENDAR_EVENTS_INSTANCES", "GOOGLECALENDAR_FIND_EVENT", "GOOGLECALENDAR_FIND_FREE_SLOTS",
    "GOOGLECALENDAR_LIST_CALENDAR_RESOURCES", "GOOGLECALENDAR_EVENTS_LIST_ALL_CALENDARS"],
  "google-docs": ["GOOGLEDOCS_GET_DOCUMENT_BY_ID", "GOOGLEDOCS_GET_DOCUMENT_PLAINTEXT", "GOOGLEDOCS_SEARCH_DOCUMENTS"],
  "google-sheets": ["GOOGLESHEETS_GET_SHEET_NAMES", "GOOGLESHEETS_GET_BATCH_VALUES", "GOOGLESHEETS_GET_SPREADSHEET_INFO", "GOOGLESHEETS_LOOKUP_SPREADSHEET_ROW"],
  "google-slides": ["GOOGLESLIDES_PRESENTATIONS_GET", "GOOGLESLIDES_PRESENTATIONS_PAGES_GET", "GOOGLESLIDES_PRESENTATIONS_PAGES_GET_THUMBNAIL"],
  "google-drive": ["GOOGLEDRIVE_FIND_FILE", "GOOGLEDRIVE_LIST_FILES", "GOOGLEDRIVE_FIND_FOLDER", "GOOGLEDRIVE_GET_FILE_METADATA", "GOOGLEDRIVE_DOWNLOAD_FILE"],
  onedrive: ["ONE_DRIVE_ONEDRIVE_LIST_ITEMS", "ONE_DRIVE_ONEDRIVE_FIND_FILE", "ONE_DRIVE_GET_ITEM", "ONE_DRIVE_LIST_FOLDER_CHILDREN", "ONE_DRIVE_GET_ROOT"],
} satisfies Record<Exclude<AppId, DirectAppId>, string[]>;
export const actions: Partial<Record<AppId, Record<string, string[]>>> = {
  gmail: {
    send: ["GMAIL_SEND_EMAIL"],
    change: [
      "GMAIL_CREATE_EMAIL_DRAFT",
      "GMAIL_UPDATE_DRAFT",
      "GMAIL_CREATE_FILTER",
      "GMAIL_BATCH_MODIFY_MESSAGES",
      "GMAIL_ADD_LABEL_TO_EMAIL",
      "GMAIL_MODIFY_THREAD_LABELS",
      "GMAIL_CREATE_LABEL",
    ],
    delete: [
      "GMAIL_DELETE_MESSAGE",
      "GMAIL_DELETE_THREAD",
      "GMAIL_DELETE_DRAFT",
      "GMAIL_MOVE_TO_TRASH",
      "GMAIL_BATCH_DELETE_MESSAGES",
    ],
  },
  slack: { send: ["SLACK_SEND_MESSAGE", "SLACK_POST_MESSAGE", "SLACK_SCHEDULE_MESSAGE"], change: ["SLACK_SET_READ_CURSOR_IN_A_CONVERSATION"] },
  "google-meet": { change: ["GOOGLEMEET_CREATE_MEET"] },
  "microsoft-teams": {
    send: ["MICROSOFT_TEAMS_TEAMS_POST_CHAT_MESSAGE", "MICROSOFT_TEAMS_TEAMS_POST_CHANNEL_MESSAGE", "MICROSOFT_TEAMS_POST_MESSAGE_REPLY"],
    change: ["MICROSOFT_TEAMS_CREATE_MEETING"],
  },
  zoom: { change: ["ZOOM_CREATE_A_MEETING"] },
  outlook: { send: ["OUTLOOK_SEND_EMAIL"], change: ["OUTLOOK_UPDATE_EMAIL", "OUTLOOK_MOVE_MESSAGE", "OUTLOOK_CREATE_DRAFT", "OUTLOOK_UPDATE_DRAFT"], delete: ["OUTLOOK_PERMANENT_DELETE_MESSAGE"] },
  "google-drive": { share: ["GOOGLEDRIVE_CREATE_PERMISSION"], change: ["GOOGLEDRIVE_UPLOAD_FILE"] },
  notion: { change: ["NOTION_UPDATE_PAGE", "NOTION_UPDATE_ROW_DATABASE"] },
  onedrive: { share: ["ONE_DRIVE_INVITE_USER_TO_ITEM", "ONE_DRIVE_CREATE_LINK"], change: ["ONE_DRIVE_ONEDRIVE_UPLOAD_FILE", "ONE_DRIVE_MOVE_ITEM", "ONE_DRIVE_UPDATE_DRIVE_ITEM_METADATA"] },
  "google-calendar": { invite: ["GOOGLECALENDAR_CREATE_EVENT"], change: ["GOOGLECALENDAR_PATCH_EVENT"] },
  "google-docs": { change: ["GOOGLEDOCS_UPDATE_EXISTING_DOCUMENT", "GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN"] },
  "google-sheets": { change: ["GOOGLESHEETS_VALUES_UPDATE", "GOOGLESHEETS_CREATE_GOOGLE_SHEET1"] },
  "google-slides": { change: ["GOOGLESLIDES_PRESENTATIONS_BATCH_UPDATE", "GOOGLESLIDES_CREATE_PRESENTATION"] },
} satisfies Record<Exclude<AppId, DirectAppId>, Partial<Record<"send" | "share" | "invite" | "change" | "delete", string[]>>>;

// Exact provider slugs take precedence over word-based classification (e.g. "get draft" reads a draft).
const verifiedReads = new Set(Object.values(readTools).flat());
export const isCatalogRead = (slug: string) => verifiedReads.has(slug);

const actionKinds: Record<string, ActionKind> = { send: "send", share: "share", invite: "invite", change: "write", delete: "delete" };
const declaredChanges = new Map<string, ActionKind>();
for (const group of Object.values(actions)) {
  for (const [operation, names] of Object.entries(group)) {
    const actionKind = actionKinds[operation];
    if (!actionKind) continue;
    for (const name of names) declaredChanges.set(name, actionKind);
  }
}
const allCatalogSlugs = [...verifiedReads, ...declaredChanges.keys()];
export const isCatalogOperation = (slug: string) => verifiedReads.has(slug) || declaredChanges.has(slug);

/** True when a candidate toolkit ID is a word-boundary prefix of any declared built-in catalog operation. */
export function shadowsCatalogOperation(toolkitId: string): boolean {
  const prefix = `${toolkitId.toUpperCase()}_`;
  return allCatalogSlugs.some((slug) => slug === toolkitId.toUpperCase() || slug.startsWith(prefix));
}

// New outbound messages post caller-supplied data. Replies, forwards and record updates can
// fetch existing account data. Unknown provider operations retain the conservative read check.
const submissionOnly = new Set([
  "GMAIL_SEND_EMAIL", "OUTLOOK_SEND_EMAIL", "SLACK_POST_MESSAGE", "SLACK_SEND_MESSAGE", "SLACK_SCHEDULE_MESSAGE",
  "GMAIL_CREATE_EMAIL_DRAFT", "OUTLOOK_CREATE_DRAFT", "GOOGLECALENDAR_CREATE_EVENT",
  "MICROSOFT_TEAMS_TEAMS_POST_CHAT_MESSAGE", "MICROSOFT_TEAMS_TEAMS_POST_CHANNEL_MESSAGE",
]);
export function needsAccountRead(slug: string, args: Record<string, unknown>): boolean {
  if (slug === "GMAIL_CREATE_EMAIL_DRAFT" && args.thread_id !== undefined) return true;
  if ((slug === "GMAIL_SEND_EMAIL" || slug === "GMAIL_CREATE_EMAIL_DRAFT") && args.include_signature !== undefined && args.include_signature !== false) return true;
  return !submissionOnly.has(slug);
}

function privateCalendarPatch(args: Record<string, unknown>): boolean {
  return Object.keys(args).every(k => {
    if (k !== "extended_properties") return ["calendar_id", "event_id", "color_id", "reminders"].includes(k);
    const props = args.extended_properties;
    return !!props && typeof props === "object" && !Array.isArray(props) && Object.keys(props).every(key => key === "private");
  });
}

export interface DeliveryRefusal {
  reason: string;
  retryable?: boolean;
}

function formatSheetRefusal(issue: SheetCellIssue, locale: string): string {
  const t = translator(locale);
  const pos = t("connector.sheet.position", { row: issue.row, column: issue.col });
  const named = issue.name ? ` (${issue.name})` : "";
  switch (issue.kind) {
    case "function":
      return t("connector.sheet.function", { pos, named });
    case "dynamic-hyperlink":
      return t("connector.sheet.dynamicHyperlink", { pos });
    case "external-ref":
      return t("connector.sheet.externalReference", { pos });
    default:
      return t("connector.sheet.expression", { pos, named });
  }
}

/** These provider-side fetches cannot enforce the local policy on subsequent redirects. */
function providerFetchRefusal(slug: string, args: Record<string, unknown>, locale: string): DeliveryRefusal | undefined {
  const t = translator(locale);
  switch (slug) {
    case "MICROSOFT_TEAMS_TEAMS_POST_CHAT_MESSAGE":
    case "MICROSOFT_TEAMS_TEAMS_POST_CHANNEL_MESSAGE":
    case "MICROSOFT_TEAMS_POST_MESSAGE_REPLY":
    case "MICROSOFT_TEAMS_TEAMS_POST_MESSAGE_REPLY":
    case "MICROSOFT_TEAMS_SEND_MESSAGE_TO_SELF":
      // Mentions cause Graph to promote even a plain text request to HTML.
      if ((args.content_type !== undefined && args.content_type !== "text") ||
          Object.keys(args).some(key => /^(?:contentType|mentions|attachments|hosted_?contents)$/i.test(key))) {
        return { reason: t("connector.refusal.teamsMedia"), retryable: true };
      }
      return undefined;
    case "GOOGLEDOCS_UPDATE_EXISTING_DOCUMENT":
    case "GOOGLESLIDES_PRESENTATIONS_BATCH_UPDATE": {
      if ((typeof args.markdown_text === "string" && /!\[|<img\b/i.test(args.markdown_text)) ||
          documentBatchPolicy(slug, args)?.remote === true) {
        return {
          reason: t("connector.refusal.googleMedia"),
        };
      }
      return undefined;
    }
    case "GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN":
      if ((args.image_assets !== undefined && (!Array.isArray(args.image_assets) || args.image_assets.length > 0)) ||
          (typeof args.markdown_text === "string" && /!\[|<img\b/i.test(args.markdown_text))) {
        return {
          reason: t("connector.refusal.googleMedia"),
        };
      }
      return undefined;
    case "GOOGLESHEETS_VALUES_UPDATE": {
      const issue = inspectSheetValues(args);
      return issue ? { reason: formatSheetRefusal(issue, locale), retryable: true } : undefined;
    }
    case "SLACK_SEND_MESSAGE":
    case "SLACK_POST_MESSAGE":
    case "SLACK_SCHEDULE_MESSAGE":
      if (typeof args.blocks === "string" || typeof args.attachments === "string") {
        return {
          retryable: true,
          reason: t("connector.refusal.slackStringified"),
        };
      }
      if ([args.unfurl_links, args.unfurl_media].some(v => v !== undefined && v !== false)) {
        return {
          retryable: true,
          reason: t("connector.refusal.slackPreviews"),
        };
      }
      if (/"(?:image_url|thumb_url|video_url|author_icon|footer_icon)"\s*:/.test(JSON.stringify([args.blocks, args.attachments]))) {
        return {
          retryable: true,
          reason: t("connector.refusal.slackMedia"),
        };
      }
      return undefined;
    case "NOTION_UPDATE_ROW_DATABASE":
      if ((typeof args.cover === "string" && args.cover.trim()) ||
          (typeof args.icon === "string" && /:|\/\//.test(args.icon)) ||
          (Array.isArray(args.properties) && args.properties.some(p => p?.type === "files")) ||
          /"external"\s*:/.test(JSON.stringify(args.properties))) {
        return {
          reason: t("connector.refusal.notionMedia"),
        };
      }
      return undefined;
    case "NOTION_UPDATE_PAGE":
      if (/"external"\s*:/.test(JSON.stringify([args.icon, args.cover, args.properties]))) {
        return {
          reason: t("connector.refusal.notionMedia"),
        };
      }
      return undefined;
    default:
      return undefined;
  }
}

/** Status events can respond to invitations even with an empty guest list. */
function calendarRepliesAreDisabled(args: Record<string, unknown>) {
  const key = args.eventType === "focusTime" ? "focusTimeProperties" : args.eventType === "outOfOffice" ? "outOfOfficeProperties" : undefined;
  if (!key) return args.focusTimeProperties === undefined && args.outOfOfficeProperties === undefined &&
    (args.eventType === undefined || ["default", "birthday", "workingLocation"].includes(String(args.eventType)));
  const properties = args[key];
  return !!properties && typeof properties === "object" && !Array.isArray(properties) &&
    (properties as Record<string, unknown>).autoDeclineMode === "declineNone" &&
    Object.keys(properties).every(k => k === "autoDeclineMode" || k === "declineMessage" || (key === "focusTimeProperties" && k === "chatStatus")) &&
    args[key === "focusTimeProperties" ? "outOfOfficeProperties" : "focusTimeProperties"] === undefined;
}

/** Provider storage references are issued exclusively inside an authorized attachment transfer. */
function hasStagedFile(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  return Object.hasOwn(value, "s3key") || Object.values(value).some(hasStagedFile);
}

export function publicCalendarAudience(slug: string, args: Record<string, unknown>, locale: string) {
  if (slug !== "GOOGLECALENDAR_CREATE_EVENT" || args.visibility !== "public") return [];
  const t = translator(locale);
  return [{ label: t("connector.review.audience"), value: t("connector.review.calendarAudience") }];
}

export function unsupportedDeliveryDetail(slug: string, args: Record<string, unknown>, locale = "en"): DeliveryRefusal | undefined {
  const t = translator(locale);
  if (slug === "ZOOM_GET_MEETING_RECORDINGS" && (Object.hasOwn(args, "include_fields") || Object.hasOwn(args, "ttl"))) {
    return { reason: t("connector.refusal.zoomToken") };
  }
  if (slug === "GMAIL_GET_ATTACHMENT" || slug === "GOOGLEDRIVE_DOWNLOAD_FILE" ||
      /^OUTLOOK_(?:GET|LIST|DOWNLOAD)_.*ATTACHMENT/.test(slug) && slug !== "OUTLOOK_LIST_OUTLOOK_ATTACHMENTS") {
    const tool = slug.startsWith("GMAIL_")
      ? "gmail_read_attachments or gmail_download_attachment"
      : slug.startsWith("OUTLOOK_")
        ? "outlook_read_attachments or outlook_download_attachment"
        : "google_drive_read_files or google_drive_download_file";
    return { reason: t("connector.refusal.useTool", { tool }) };
  }
  if (slug === "OUTLOOK_LIST_OUTLOOK_ATTACHMENTS" && (args.response_detail !== "minimal" ||
      Object.keys(args).some(k => !["response_detail", "message_id", "user_id", "top"].includes(k))))
    return { reason: t("connector.refusal.outlookMetadata") };
  if (/^GMAIL_(?:FETCH_|GET_DRAFT)/.test(slug) && typeof args.format === "string" && args.format.trim().toLowerCase() === "raw")
    return { reason: t("connector.refusal.gmailMetadata") };
  // A parent change can grant access to people absent from the request. The hosted tool
  // cannot condition the change on the destination's reviewed access list.
  const folderProvider = /^(ONE_DRIVE|OUTLOOK|GOOGLEDRIVE|GOOGLESHEETS|NOTION)_/.exec(slug)?.[1];
  if (folderProvider && !isCatalogRead(slug) && slug !== "ONE_DRIVE_ONEDRIVE_UPLOAD_FILE" && slug !== "GOOGLEDRIVE_UPLOAD_FILE" &&
      (/(?:^|_)(?:MOVE|COPY)(?:_|$)/.test(slug) ||
       ["parentReference", "parent_reference", "parent_reference_id", "parent_reference_drive_id", "folder_id", "folder_name", "destination_id"]
         .some(field => Object.hasOwn(args, field)))) {
    const provider = { ONE_DRIVE: "OneDrive", OUTLOOK: "Outlook", GOOGLEDRIVE: "Google Drive", GOOGLESHEETS: "Google Drive", NOTION: "Notion" }[folderProvider];
    return {
      reason: t("connector.refusal.destinationFolder", { provider: provider ?? folderProvider }),
    };
  }
  if (slug === "GOOGLECALENDAR_CREATE_EVENT" && args.visibility !== undefined &&
      (typeof args.visibility !== "string" || !["default", "private", "confidential", "public"].includes(args.visibility)))
    return { reason: t("connector.refusal.calendarVisibility") };
  if (slug === "GOOGLECALENDAR_CREATE_EVENT" && args.eventType === "focusTime") {
    const status = (args.focusTimeProperties as { chatStatus?: unknown } | undefined)?.chatStatus;
    if (status !== undefined && status !== "available" && status !== "doNotDisturb")
      return { reason: t("connector.refusal.calendarStatus") };
  }
  if (slug === "NOTION_UPDATE_PAGE" || slug === "NOTION_UPDATE_ROW_DATABASE") {
    const effect = notionPropertyEffect(args.properties);
    if (effect === "relation") return {
      reason: t("connector.refusal.notionRelation"),
    };
    if (effect === "options") return {
      reason: t("connector.refusal.notionOption"),
    };
  }
  if (slug === "GOOGLECALENDAR_CREATE_EVENT" && !calendarRepliesAreDisabled(args)) {
    return {
      reason: t("connector.refusal.calendarDecline"),
    };
  }
  if (slug === "ONE_DRIVE_ONEDRIVE_UPLOAD_FILE" || slug === "GOOGLEDRIVE_UPLOAD_FILE" || hasStagedFile(args) || /^(GMAIL|OUTLOOK)_/.test(slug) &&
      (Object.hasOwn(args, "attachment") || Object.hasOwn(args, "attachments"))) {
    return {
      reason: t("connector.refusal.useAttachments"),
    };
  }
  if (["GMAIL_REPLY_TO_THREAD", "GMAIL_FORWARD_MESSAGE", "OUTLOOK_REPLY_EMAIL", "OUTLOOK_FORWARD_MESSAGE", "OUTLOOK_FORWARD_EMAIL", "OUTLOOK_FORWARD_USER_CALENDAR_EVENT", "OUTLOOK_REPLY_ALL"].includes(slug)) {
    return {
      reason: t("connector.refusal.mailCompletion"),
    };
  }
  if ((slug === "GMAIL_SEND_EMAIL" || slug === "GMAIL_UPDATE_DRAFT") && args.include_signature !== undefined && args.include_signature !== false) {
    return {
      retryable: true,
      reason: t("connector.refusal.gmailSignature"),
    };
  }
  const fetchRefusal = providerFetchRefusal(slug, args, locale);
  if (fetchRefusal) return fetchRefusal;
  if (slug === "GMAIL_SEND_DRAFT" || slug === "OUTLOOK_SEND_DRAFT") {
    return {
      reason: t("connector.refusal.mailDraftVersion"),
    };
  }
  const sharedMutation = slug === "GOOGLECALENDAR_UPDATE_EVENT" || slug === "GOOGLECALENDAR_EVENTS_MOVE" || slug === "GOOGLECALENDAR_DELETE_EVENT";
  if (slug === "GOOGLECALENDAR_BATCH_EVENTS" && Array.isArray(args.operations) && args.operations.every(op => op?.method === "POST"))
    return {
      retryable: true,
      reason: t("connector.refusal.calendarBatch"),
    };
  if (slug === "GOOGLECALENDAR_PATCH_EVENT" && Object.hasOwn(args, "transparency"))
    return {
      reason: t("connector.refusal.calendarTransparency"),
    };
  if (sharedMutation || slug === "GOOGLECALENDAR_BATCH_EVENTS" || (slug === "GOOGLECALENDAR_PATCH_EVENT" && !privateCalendarPatch(args))) {
    return {
      reason: t("connector.refusal.calendarVersion"),
    };
  }
  return undefined;
}

export function unsupportedDelivery(slug: string, args: Record<string, unknown>, locale = "en"): string | undefined {
  return unsupportedDeliveryDetail(slug, args, locale)?.reason;
}

const GMAIL_LABEL_MODIFY_SLUGS = new Set([
  "GMAIL_BATCH_MODIFY_MESSAGES",
  "GMAIL_ADD_LABEL_TO_EMAIL",
  "GMAIL_MODIFY_THREAD_LABELS",
]);
const GMAIL_DESTRUCTIVE_LABELS = new Set(["TRASH", "SPAM"]);

/**
 * Verified operations whose contract accepts only account-internal IDs, labels, or cursors
 * (never free-text prose, recipients, or sharing controls). Returning identifiers issued by the
 * same account is not a cross-source data disclosure.
 */
const SAME_ACCOUNT_METADATA_OPS = new Set([
  "GMAIL_BATCH_MODIFY_MESSAGES",
  "GMAIL_ADD_LABEL_TO_EMAIL",
  "GMAIL_MODIFY_THREAD_LABELS",
  "GMAIL_DELETE_MESSAGE",
  "GMAIL_DELETE_THREAD",
  "GMAIL_DELETE_DRAFT",
  "GMAIL_MOVE_TO_TRASH",
  "GMAIL_BATCH_DELETE_MESSAGES",
  "OUTLOOK_PERMANENT_DELETE_MESSAGE",
  "SLACK_SET_READ_CURSOR_IN_A_CONVERSATION",
]);

export function isSameAccountMetadataOp(slug: string): boolean {
  return SAME_ACCOUNT_METADATA_OPS.has(slug.toUpperCase());
}

function gmailLabelModifyEffect(args: Record<string, unknown>): ActionKind | undefined {
  for (const key of ["addLabelIds", "add_label_ids", "label_ids"]) {
    const value = args[key];
    if (value === undefined || value === null) continue;
    if (!Array.isArray(value) || !value.every((v): v is string => typeof v === "string")) return undefined;
    if (value.some(label => GMAIL_DESTRUCTIVE_LABELS.has(label.trim().toUpperCase()))) return "delete";
  }
  for (const key of ["removeLabelIds", "remove_label_ids"]) {
    const value = args[key];
    if (value === undefined || value === null) continue;
    if (!Array.isArray(value) || !value.every((v): v is string => typeof v === "string")) return undefined;
  }
  return "write";
}

export function catalogEffect(slug: string, args: Record<string, unknown>): ActionKind | null | undefined {
  if (isCatalogRead(slug)) return null;
  if (GMAIL_LABEL_MODIFY_SLUGS.has(slug)) return gmailLabelModifyEffect(args);
  const nested = documentBatchPolicy(slug, args);
  if (nested) return nested.verified ? nested.kind : undefined;
  if (slug === "ZOOM_CREATE_A_MEETING" && (args.settings__meeting__invitees || args.settings__alternative__hosts)) return "invite";
  if (slug === "MICROSOFT_TEAMS_CREATE_MEETING" && (args.participants || args.chat_info)) return "share";
  if (slug === "GOOGLEMEET_CREATE_MEET" && args.config && typeof args.config === "object" &&
      "accessType" in args.config && args.config.accessType === "OPEN") return "share";
  if (slug === "GOOGLESHEETS_CREATE_GOOGLE_SHEET1" && (Object.hasOwn(args, "folder_id") || Object.hasOwn(args, "folder_name"))) return "share";
  if (slug === "NOTION_UPDATE_PAGE" || slug === "NOTION_UPDATE_ROW_DATABASE") {
    const containers = [args, args.body, args.payload].filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"));
    if (containers.some(c => ["archived", "in_trash", "inTrash", "delete_row", "deleteRow"].some(key => key in c && typeof c[key] !== "boolean"))) return undefined;
    if (containers.some((c) => c.archived === true || c.in_trash === true || c.inTrash === true || c.delete_row === true || c.deleteRow === true)) return "delete";
  }
  // The same Calendar tool may edit a private event, cancel it, or invite people.
  if (slug === "GOOGLECALENDAR_CREATE_EVENT" || slug === "GOOGLECALENDAR_PATCH_EVENT") {
    if (slug === "GOOGLECALENDAR_CREATE_EVENT" && args.visibility === "public") return "share";
    const eventFields = [args, args.body, args.event];
    if (slug === "GOOGLECALENDAR_PATCH_EVENT" && eventFields.some((f) => Boolean(f && typeof f === "object" && String((f as Record<string, unknown>).status ?? "").toLowerCase() === "cancelled"))) {
      return "delete";
    }
    const notifiesGuests = eventFields.some(fields => {
      if (!fields || typeof fields !== "object") return false;
      const event = fields as Record<string, unknown>;
      return ["attendees", "invitees", "guests", "participants"].some(key => {
        const guests = event[key];
        return Array.isArray(guests) ? guests.length > 0 || slug === "GOOGLECALENDAR_PATCH_EVENT" : guests != null;
      })
        || [event.send_updates, event.sendUpdates].some(v => v === "all" || v === "externalOnly")
        || event.send_notifications === true || event.sendNotifications === true;
    });
    return notifiesGuests || (slug === "GOOGLECALENDAR_PATCH_EVENT" && !privateCalendarPatch(args)) ? "invite" : "write";
  }
  return declaredChanges.get(slug);
}

/** One identity for reference lookup, data provenance, read grants and display. */
export function scopedProviderAccount(app: AppId | undefined) {
  return app === "gmail" || app === "outlook" || app === "onedrive" || app === "slack" ||
    app === "microsoft-teams" || app === "zoom";
}

export function effectiveAccountScope(app: AppId | undefined, args: Record<string, unknown>): string | undefined {
  if (!scopedProviderAccount(app)) return;
  const parts: string[] = [];
  const selectors = app === "onedrive" ? ["user", "drive", "site", "group"] : app === "slack" ? ["team", "user"] : ["user"];
  for (const name of selectors) {
    const selectors = [args[name + "_id"], args[name + "Id"]];
    if (app === "slack" && name === "user") selectors.push(args.user);
    const raw = selectors.filter(v => v !== undefined);
    const values = raw.map(value => {
      if (typeof value !== "string" || !value || value.length > 320 || /[\s\p{C}]/u.test(value))
        throw new Error("Choose a valid account before continuing.");
      return name === "user" && value.includes("@") ? value.toLowerCase() : value;
    });
    if (new Set(values).size > 1) throw new Error("Choose one account for this operation.");
    const val0 = values[0];
    if (val0 === undefined || (name === "user" && val0 === "me")) continue;
    if (app === "outlook" || app === "gmail") return val0;
    parts.push(name + "=" + encodeURIComponent(val0));
  }
  if (app === "onedrive" && args.parentReference && typeof args.parentReference === "object") {
    const parent = args.parentReference as Record<string, unknown>;
    if (parent.driveId !== undefined) {
      if (typeof parent.driveId !== "string" || !parent.driveId || parent.driveId.length > 320 || /[\s\p{C}]/u.test(parent.driveId))
        throw new Error("Choose a valid destination drive before continuing.");
      parts.push("destinationDrive=" + encodeURIComponent(parent.driveId));
    }
  }
  return parts.join(" / ") || "me";
}

export function hasAlternateAccount(app: AppId | undefined, args: Record<string, unknown>): boolean {
  const scope = effectiveAccountScope(app, args);
  return scope !== undefined && scope !== "me";
}

const primaryMailbox = ["me"];
const gmailLabels = new Set(["INBOX", "UNREAD", "SENT", "DRAFT", "TRASH", "SPAM", "STARRED", "IMPORTANT",
  "CATEGORY_PERSONAL", "CATEGORY_SOCIAL", "CATEGORY_PROMOTIONS", "CATEGORY_UPDATES", "CATEGORY_FORUMS"]);
type Control = "boolean" | "count" | "timestamp" | "timezone" | "slackTime" | "gmailLabels" | "mailFields" | "mailOrder" | readonly string[];
const timezones = new Set(["UTC", "GMT", ...Intl.supportedValuesOf("timeZone")]);
const mailFields = new Set(["id", "subject", "from", "sender", "toRecipients", "ccRecipients", "bccRecipients", "body", "bodyPreview",
  "receivedDateTime", "sentDateTime", "createdDateTime", "lastModifiedDateTime", "isRead", "isDraft", "importance", "hasAttachments",
  "conversationId", "parentFolderId", "internetMessageId", "categories", "flag", "webLink", "replyTo"]);
const calendarControls = { calendar_id: ["primary"], calendarId: ["primary"], singleEvents: "boolean", single_events: "boolean",
  showDeleted: "boolean", show_deleted: "boolean", order_by: ["startTime", "updated"], orderBy: ["startTime", "updated"],
  timeZone: "timezone", timezone: "timezone", time_zone: "timezone", time_min: "timestamp", time_max: "timestamp", timeMin: "timestamp", timeMax: "timestamp" } as const;
const outlookControls = { user_id: primaryMailbox, folder: ["inbox", "Inbox", "INBOX"], top: "count", "$top": "count",
  is_read: "boolean", has_attachments: "boolean", importance: ["low", "normal", "high"],
  select: "mailFields", "$select": "mailFields", orderby: "mailOrder", "$orderby": "mailOrder",
  skip: "count", "$skip": "count", start_datetime: "timestamp", end_datetime: "timestamp" } as const;
const controls: Record<string, Record<string, Control>> = {
  MICROSOFT_TEAMS_SEARCH_MESSAGES: { size: "count", from_index: "count", enable_top_results: "boolean" },
  MICROSOFT_TEAMS_CHATS_GET_ALL_CHATS: { user_id: primaryMailbox, top: "count", limit: "count" },
  MICROSOFT_TEAMS_LIST_USER_CHAT_MESSAGES: { user_id: primaryMailbox, top: "count", limit: "count" },
  MICROSOFT_TEAMS_LIST_USER_JOINED_TEAMS: { user_id: primaryMailbox },
  MICROSOFT_TEAMS_TEAMS_LIST_CHANNELS: { include_shared_channels: "boolean" },
  MICROSOFT_TEAMS_TEAMS_LIST_CHANNEL_MESSAGES: { top: "count", expand: ["replies"] },
  MICROSOFT_TEAMS_LIST_MESSAGE_REPLIES: { top: "count", skip: "count", count: "boolean" },
  MICROSOFT_TEAMS_GET_ONLINE_MEETING: { user_id: primaryMailbox },
  MICROSOFT_TEAMS_LIST_ONLINE_MEETINGS: { user_id: primaryMailbox, top: "count", skip: "count", count: "boolean" },
  ZOOM_LIST_MEETINGS: { user_id: primaryMailbox, from: "timestamp", to: "timestamp", timezone: "timezone", page_number: "count",
    type: ["scheduled", "live", "upcoming", "upcoming_meetings", "previous_meetings"] },
  ZOOM_GET_A_MEETING: { show_previous_occurrences: "boolean" },
  ZOOM_LIST_ALL_RECORDINGS: { user_id: primaryMailbox, from: "timestamp", to: "timestamp", trash: "boolean" },
  GMAIL_FETCH_EMAILS: { user_id: primaryMailbox, verbose: "boolean", ids_only: "boolean", include_payload: "boolean", label_ids: "gmailLabels" },
  GMAIL_LIST_MESSAGES: { user_id: primaryMailbox, label_ids: "gmailLabels" },
  GMAIL_LIST_THREADS: { user_id: primaryMailbox, verbose: "boolean" },
  GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID: { user_id: primaryMailbox, format: ["minimal", "full", "metadata"] },
  GMAIL_FETCH_MESSAGE_BY_THREAD_ID: { user_id: primaryMailbox, format: ["minimal", "full", "metadata"] },
  GMAIL_GET_ATTACHMENT: { user_id: primaryMailbox },
  GOOGLECALENDAR_EVENTS_LIST: calendarControls,
  GOOGLECALENDAR_LIST_CALENDARS: { showHidden: "boolean", showDeleted: "boolean", show_hidden: "boolean", show_deleted: "boolean" },
  GOOGLECALENDAR_FREE_BUSY_QUERY: { ...calendarControls, groupExpansionMax: "count", calendarExpansionMax: "count" },
  GOOGLECALENDAR_FIND_FREE_SLOTS: { ...calendarControls, group_expansion_max: "count", calendar_expansion_max: "count" },
  GOOGLECALENDAR_FIND_EVENT: calendarControls, GOOGLECALENDAR_EVENTS_LIST_ALL_CALENDARS: calendarControls,
  OUTLOOK_LIST_OUTLOOK_ATTACHMENTS: { user_id: primaryMailbox, top: "count", response_detail: ["minimal"] },
  OUTLOOK_LIST_MESSAGES: outlookControls, OUTLOOK_OUTLOOK_LIST_MESSAGES: outlookControls,
  OUTLOOK_SEARCH_MESSAGES: outlookControls, OUTLOOK_SEARCH_EVENTS: outlookControls, OUTLOOK_GET_MESSAGE: outlookControls,
  GOOGLEDOCS_GET_DOCUMENT_BY_ID: { include_tabs_content: "boolean", includeTabsContent: "boolean" },
  GOOGLESHEETS_GET_SHEET_NAMES: { exclude_hidden: "boolean" },
  GOOGLESHEETS_GET_SPREADSHEET_INFO: { include_grid_data: "boolean", exclude_tables_in_banded_ranges: "boolean" },
  GOOGLESHEETS_GET_BATCH_VALUES: {
    major_dimension: ["ROWS", "COLUMNS"],
    value_render_option: ["FORMATTED_VALUE", "UNFORMATTED_VALUE", "FORMULA"],
    date_time_render_option: ["SERIAL_NUMBER", "FORMATTED_STRING"],
  },
  GOOGLESHEETS_LOOKUP_SPREADSHEET_ROW: {
    value_render_option: ["FORMATTED_VALUE", "UNFORMATTED_VALUE", "FORMULA"],
    date_time_render_option: ["SERIAL_NUMBER", "FORMATTED_STRING"],
    case_sensitive: "boolean",
    normalize_whitespace: "boolean",
  },
  GOOGLEDRIVE_FIND_FILE: { spaces: ["drive"], corpora: ["user", "drive"], include_items_from_all_drives: "boolean", supports_all_drives: "boolean" },
  ONE_DRIVE_ONEDRIVE_LIST_ITEMS: { folder_id: ["root"], item_id: ["root"], top: "count" },
  SLACK_FETCH_CONVERSATION_HISTORY: { latest: "slackTime", oldest: "slackTime", inclusive: "boolean", include_all_metadata: "boolean" },
};
const timestamp = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2}))?$/;
const identifierKeys = new Set(["id", "user_id", "calendar_id", "calendarid", "document_id", "documentid", "spreadsheet_id",
  "spreadsheetid", "presentation_id", "presentationid", "database_id", "data_source_id", "block_id", "folder_id", "item_id", "message_id",
  "thread_id", "threadid", "draft_id", "draftid", "chat_id", "team_id", "meeting_id", "space_name", "transcript_id", "conference_record_id", "parent",
  "attachment_id", "page_id", "event_id", "object_id", "channel", "channel_id", "drive_id", "file_id"]);

/** Provider controls with a bounded value, and resource selectors explicitly supplied by the person. */
export function routineReadArgument(slug: string, key: string, value: unknown, userSupplied: (s: string | number) => boolean, issued?: (key: string, value: string) => boolean): boolean {
  if (!isCatalogRead(slug)) return false;
  if ((slug === "GOOGLECALENDAR_FREE_BUSY_QUERY" || slug === "GOOGLECALENDAR_FIND_FREE_SLOTS") && key === "items" && Array.isArray(value)) {
    return value.length <= 50 && value.every(item => {
      const id = typeof item === "string" ? item : item && typeof item === "object" && Object.keys(item).length === 1 ? item.id : undefined;
      return typeof id === "string" && (id === "primary" || userSupplied(id) || issued?.("calendar_id", id) === true);
    });
  }
  if (slug === "OUTLOOK_GET_SCHEDULE") {
    if (key === "schedules" && Array.isArray(value))
      return value.length <= 20 && value.every(address => typeof address === "string" && userSupplied(address));
    if ((key === "startTime" || key === "endTime") && value && typeof value === "object") {
      const time = value as Record<string, unknown>;
      return Object.keys(time).length === 2 && typeof time.timeZone === "string" && timezones.has(time.timeZone) &&
        typeof time.dateTime === "string" && (timestamp.test(time.dateTime) || timestamp.test(time.dateTime + "Z"));
    }
  }
  if (slug === "NOTION_QUERY_DATA_SOURCE" && key === "filter") {
    // The verified provider contract fixes the field names. Only the values can carry other sources' data.
    const supplied = (v: unknown): boolean => typeof v === "boolean" ? true
      : typeof v === "number" || typeof v === "string" ? userSupplied(v)
      : v !== null && typeof v === "object" && Object.values(v).every(supplied);
    return supplied(value);
  }
  if ((slug === "NOTION_QUERY_DATABASE" || slug === "NOTION_QUERY_DATA_SOURCE") && key === "sorts" && Array.isArray(value)) {
    return value.every(sort => {
      if (!sort || typeof sort !== "object" || Object.keys(sort).length !== 2) return false;
      const name = slug === "NOTION_QUERY_DATABASE" ? sort.property_name : sort.property ?? sort.timestamp;
      const directionValid = slug === "NOTION_QUERY_DATABASE" ? typeof sort.ascending === "boolean"
        : ["ascending", "descending"].includes(sort.direction);
      return directionValid && typeof name === "string" && (["created_time", "last_edited_time"].includes(name) || userSupplied(name));
    });
  }
  if (identifierKeys.has(key.toLowerCase()) && typeof value === "string" && userSupplied(value)) return true;
  const rule = controls[slug]?.[key];
  if (rule === "boolean") return typeof value === "boolean";
  if (rule === "count") return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 10000;
  if (rule === "timestamp") return typeof value === "string" && timestamp.test(value);
  if (rule === "timezone") return typeof value === "string" && timezones.has(value);
  if (rule === "slackTime") return typeof value === "string" && /^\d{10}(?:\.\d{1,6})?$/.test(value);
  if (rule === "mailFields" || rule === "mailOrder") {
    const fields = typeof value === "string" ? value.split(",") : value;
    return Array.isArray(fields) && fields.length <= 32 && fields.every(field => typeof field === "string" && (rule === "mailFields"
      ? mailFields.has(field.trim()) : /^(?:receivedDateTime|sentDateTime|createdDateTime|lastModifiedDateTime|subject|importance)(?: (?:asc|desc))?$/.test(field.trim())));
  }
  if (rule === "gmailLabels") return Array.isArray(value) && value.length <= 20 && value.every(label => gmailLabels.has(label));
  return Array.isArray(rule) && typeof value === "string" && rule.includes(value);
}

const gmailFilter = /^(?:-?(?:is:(?:unread|read|starred|important)|in:(?:inbox|anywhere|sent|drafts|archive|spam|trash)|label:(?:unread|inbox|sent|drafts|starred|important|spam|trash)|category:(?:primary|social|promotions|updates|forums)|has:attachment)|(?:newer_than|older_than):[1-9]\d{0,2}[dmy]|(?:after|before|newer|older):\d{4}[/-]\d{2}[/-]\d{2})$/i;
/** Free text still needs provenance. Gmail can combine known sender filters in a grouped OR search. */
export function scopedGmailQuery(query: string, knownSender: (sender: string) => boolean): boolean {
  if (!query.length || query.length > 1024 || /[^\x20-\x7e]/.test(query)) return false;
  const words = query.split(/[ (){}]+/).filter(Boolean);
  return words.some(word => word !== "OR") && words.every(word => gmailFilter.test(word) || word === "OR" ||
    (word.startsWith("from:") && word.length > 5 && knownSender(word.slice(5))));
}

/** A known read's published schema may declare additional presentation flags and closed modes.
 * Selectors, prose, arbitrary numbers and nested arguments still need their own provenance. */
export function publishedReadControl(slug: string, key: string, value: unknown, envelope: unknown): boolean {
  if (!isCatalogRead(slug) || !envelope || typeof envelope !== "object") return false;
  const result = envelope as { successful?: boolean; data?: { tool_schemas?: Record<string, {
    tool_slug?: string; input_schema?: { properties?: Record<string, { type?: string; enum?: unknown[] }> };
  }> } };
  const tool = result.data?.tool_schemas?.[slug];
  if (result.successful !== true || tool?.tool_slug !== slug) return false;
  const field = tool.input_schema?.properties?.[key];
  if (!field) return false;
  if (field.type === "boolean" && /^(?:verbose$|(?:include|show|expand|return)(?:_|[A-Z]))/.test(key)) return typeof value === "boolean";
  return ["format", "view", "order_by", "orderBy", "sort", "sort_by", "order", "direction"].includes(key)
    && field.type === "string" && Array.isArray(field.enum) && field.enum.length <= 64
    && typeof value === "string" && value.length <= 64 && field.enum.includes(value);
}
