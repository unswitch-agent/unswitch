// Independent examples from the provider input contracts. Keep the expected decision literal:
// changing a runtime declaration must not change the outcome expected by this table.
import type { ActionKind, AppId, DirectAppId } from "../../shared/types.ts";
type Args = Record<string, unknown>;
type Decision = "automatic" | "handoff" | ActionKind;
type Example = [slug: string, decision: Decision, args?: Args];
const recipient = "guest@example.test";
const message = { subject: "Minutes", body: "Meeting notes" };
const start = "2026-12-02T10:00:00Z", end = "2026-12-02T11:00:00Z";
const channel = "C12345678";
const slackPost = { channel, markdown_text: "Minutes" };
const page = { page_id: "page-1" }, database = { database_id: "db-1" };
const sheet = { spreadsheet_id: "sheet-1" };
const slide = { presentationId: "deck" }, slidePage = { ...slide, pageObjectId: "page-1" };
const properties = { Name: { title: [{ text: { content: "Minutes" } }] } };

// 'automatic' indicates a read with read-only access. 'write' is an edit. The
// default reviews for draft changes and lasting changes are spelled out separately below.
export const hostedExamples = {
  gmail: [
    ["GMAIL_FETCH_EMAILS", "automatic", { query: "is:unread" }],
    ["GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", "automatic", { message_id: "msg-1" }],
    ["GMAIL_GET_ATTACHMENT", "handoff", { message_id: "msg-1", attachment_id: "attachment-1", file_name: "minutes.pdf" }],
    ["GMAIL_FETCH_MESSAGE_BY_THREAD_ID", "automatic", { thread_id: "thread-1" }],
    ["GMAIL_LIST_THREADS", "automatic"], ["GMAIL_GET_DRAFT", "automatic", { draft_id: "draft-1" }],
    ["GMAIL_LIST_DRAFTS", "automatic"], ["GMAIL_LIST_LABELS", "automatic"], ["GMAIL_GET_LABEL", "automatic", { id: "INBOX" }],
    ["GMAIL_LIST_MESSAGES", "automatic"], ["GMAIL_LIST_FILTERS", "automatic"], ["GMAIL_GET_FILTER", "automatic", { id: "rule-1" }],
    ["GMAIL_LIST_SEND_AS", "automatic"], ["GMAIL_GET_PROFILE", "automatic"], ["GMAIL_GET_CONTACTS", "automatic"],
    ["GMAIL_SEND_EMAIL", "send", { ...message, recipient_email: recipient }],
    ["GMAIL_CREATE_EMAIL_DRAFT", "write", { ...message, recipient_email: recipient }],
    ["GMAIL_UPDATE_DRAFT", "write", { draft_id: "draft-1", ...message }],
    ["GMAIL_CREATE_FILTER", "write", { criteria: { from: recipient }, action: { addLabelIds: ["STARRED"] } }],
    ["GMAIL_BATCH_MODIFY_MESSAGES", "write", { userId: "me", messageIds: ["msg-1", "msg-2"], addLabelIds: ["Label_Fixture"] }],
    ["GMAIL_ADD_LABEL_TO_EMAIL", "write", { user_id: "me", message_id: "msg-1", add_label_ids: ["Label_Fixture"] }],
    ["GMAIL_MODIFY_THREAD_LABELS", "write", { user_id: "me", thread_id: "thread-1", add_label_ids: ["Label_Fixture"] }],
    ["GMAIL_CREATE_LABEL", "write", { user_id: "me", label_name: "Triage/Receipts" }],
    ["GMAIL_DELETE_MESSAGE", "delete", { message_id: "msg-1" }], ["GMAIL_DELETE_THREAD", "delete", { id: "thread-1" }],
    ["GMAIL_DELETE_DRAFT", "delete", { draft_id: "draft-1" }],
    ["GMAIL_MOVE_TO_TRASH", "delete", { user_id: "me", message_id: "msg-1" }],
    ["GMAIL_BATCH_DELETE_MESSAGES", "delete", { user_id: "me", ids: ["msg-1", "msg-2"] }],
  ],
  outlook: [
    ["OUTLOOK_LIST_OUTLOOK_ATTACHMENTS", "automatic", { message_id: "msg-1", response_detail: "minimal" }],
    ["OUTLOOK_LIST_MESSAGES", "automatic", { top: 10 }], ["OUTLOOK_OUTLOOK_LIST_MESSAGES", "automatic", { top: 10 }],
    ["OUTLOOK_GET_MESSAGE", "automatic", { message_id: "message-1" }], ["OUTLOOK_SEARCH_MESSAGES", "automatic", { query: "minutes" }],
    ["OUTLOOK_SEARCH_EVENTS", "automatic", { start_datetime: start, end_datetime: end }], ["OUTLOOK_LIST_EVENTS", "automatic"],
    ["OUTLOOK_LIST_CALENDARS", "automatic"], ["OUTLOOK_LIST_MAIL_FOLDERS", "automatic"],
    ["OUTLOOK_LIST_MAIL_FOLDER_MESSAGES", "automatic", { mail_folder_id: "inbox" }],
    ["OUTLOOK_GET_USER_CALENDAR_EVENT", "automatic", { user_id: "me", event_id: "event-1" }],
    ["OUTLOOK_GET_SCHEDULE", "automatic", { schedules: [recipient], startTime: { dateTime: start, timeZone: "UTC" }, endTime: { dateTime: end, timeZone: "UTC" } }],
    ["OUTLOOK_SEND_EMAIL", "send", { to: recipient, ...message }],
    ["OUTLOOK_UPDATE_EMAIL", "write", { message_id: "message-1", is_read: true }],
    ["OUTLOOK_MOVE_MESSAGE", "handoff", { message_id: "message-1", destination_id: "archive" }],
    ["OUTLOOK_CREATE_DRAFT", "write", { ...message }], ["OUTLOOK_UPDATE_DRAFT", "write", { message_id: "draft-1", subject: "Revised" }],
    ["OUTLOOK_PERMANENT_DELETE_MESSAGE", "delete", { message_id: "message-1" }],
  ],
  slack: [
    ["SLACK_FETCH_CONVERSATION_HISTORY", "automatic", { channel }], ["SLACK_LIST_CONVERSATIONS", "automatic"],
    ["SLACK_SEARCH_MESSAGES", "automatic", { query: "minutes" }], ["SLACK_LIST_UNREAD_CHANNEL_MESSAGES", "automatic", { channel }],
    ["SLACK_LIST_ALL_CHANNELS", "automatic"], ["SLACK_LIST_ALL_SLACK_TEAM_CHANNELS_WITH_VARIOUS_FILTERS", "automatic"],
    ["SLACK_SEND_MESSAGE", "send", slackPost], ["SLACK_POST_MESSAGE", "send", slackPost],
    ["SLACK_SCHEDULE_MESSAGE", "send", { channel, text: "Minutes", post_at: String(Math.floor(Date.now() / 1000) + 3600) }],
    ["SLACK_SET_READ_CURSOR_IN_A_CONVERSATION", "write", { channel, ts: "1796200000.000001" }],
  ],
  notion: [
    ["NOTION_QUERY_DATABASE", "automatic", database], ["NOTION_FETCH_BLOCK_CONTENTS", "automatic", { block_id: "block-1" }],
    ["NOTION_SEARCH_NOTION_PAGE", "automatic", { query: "Minutes" }], ["NOTION_RETRIEVE_PAGE", "automatic", page],
    ["NOTION_GET_PAGE_MARKDOWN", "automatic", page], ["NOTION_FETCH_DATABASE", "automatic", database],
    ["NOTION_QUERY_DATA_SOURCE", "automatic", { data_source_id: "source-1" }], ["NOTION_UPDATE_PAGE", "write", { ...page, properties }],
    ["NOTION_UPDATE_ROW_DATABASE", "write", { row_id: "row-1", properties: [{ name: "Title", type: "title", value: "Minutes" }] }],
  ],
  "google-calendar": [
    ["GOOGLECALENDAR_EVENTS_LIST", "automatic", { calendarId: "primary" }], ["GOOGLECALENDAR_LIST_CALENDARS", "automatic"],
    ["GOOGLECALENDAR_FREE_BUSY_QUERY", "automatic", { items: [{ id: "primary" }], timeMin: start, timeMax: end }],
    ["GOOGLECALENDAR_EVENTS_GET", "automatic", { event_id: "event-1" }],
    ["GOOGLECALENDAR_EVENTS_INSTANCES", "automatic", { calendarId: "primary", eventId: "event-1" }],
    ["GOOGLECALENDAR_FIND_EVENT", "automatic", { query: "Minutes" }], ["GOOGLECALENDAR_FIND_FREE_SLOTS", "automatic", { time_min: start, time_max: end }],
    ["GOOGLECALENDAR_LIST_CALENDAR_RESOURCES", "automatic"], ["GOOGLECALENDAR_EVENTS_LIST_ALL_CALENDARS", "automatic", { time_min: start, time_max: end }],
    ["GOOGLECALENDAR_CREATE_EVENT", "invite", { summary: "Minutes", start_datetime: start, end_datetime: end, attendees: [recipient] }],
    ["GOOGLECALENDAR_PATCH_EVENT", "write", { event_id: "event-1", calendar_id: "primary", color_id: "2" }],
  ],
  "google-drive": [
    ["GOOGLEDRIVE_FIND_FILE", "automatic", { q: "name = 'Minutes'" }], ["GOOGLEDRIVE_LIST_FILES", "automatic"],
    ["GOOGLEDRIVE_FIND_FOLDER", "automatic", { name_exact: "Minutes" }], ["GOOGLEDRIVE_GET_FILE_METADATA", "automatic", { fileId: "file-1" }],
    ["GOOGLEDRIVE_DOWNLOAD_FILE", "handoff", { fileId: "file-1" }],
    ["GOOGLEDRIVE_CREATE_PERMISSION", "share", { file_id: "file-1", role: "reader", type: "user", email_address: recipient }],
  ],
  "google-docs": [
    ["GOOGLEDOCS_GET_DOCUMENT_BY_ID", "automatic", { id: "doc-1" }], ["GOOGLEDOCS_GET_DOCUMENT_PLAINTEXT", "automatic", { document_id: "doc-1" }],
    ["GOOGLEDOCS_SEARCH_DOCUMENTS", "automatic", { query: "Minutes" }],
    ["GOOGLEDOCS_UPDATE_EXISTING_DOCUMENT", "write", { document_id: "doc-1", edit_docs: [{ insertText: { location: { index: 1 }, text: "Minutes" } }] }],
    ["GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN", "write", { title: "Minutes", markdown_text: "Minutes" }],
  ],
  "google-sheets": [
    ["GOOGLESHEETS_GET_SHEET_NAMES", "automatic", sheet], ["GOOGLESHEETS_GET_BATCH_VALUES", "automatic", { ...sheet, ranges: ["Sheet1!A1"] }],
    ["GOOGLESHEETS_GET_SPREADSHEET_INFO", "automatic", sheet], ["GOOGLESHEETS_LOOKUP_SPREADSHEET_ROW", "automatic", { ...sheet, query: "Minutes" }],
    ["GOOGLESHEETS_VALUES_UPDATE", "write", { ...sheet, range: "Sheet1!A1", values: [["Minutes"]], value_input_option: "RAW" }],
    ["GOOGLESHEETS_CREATE_GOOGLE_SHEET1", "write", { title: "Minutes" }],
  ],
  "google-slides": [
    ["GOOGLESLIDES_PRESENTATIONS_GET", "automatic", slide], ["GOOGLESLIDES_PRESENTATIONS_PAGES_GET", "automatic", slidePage],
    ["GOOGLESLIDES_PRESENTATIONS_PAGES_GET_THUMBNAIL", "automatic", slidePage],
    ["GOOGLESLIDES_PRESENTATIONS_BATCH_UPDATE", "write", { ...slide, requests: [{ insertText: { objectId: "title", text: "Minutes", insertionIndex: 0 } }] }],
    ["GOOGLESLIDES_CREATE_PRESENTATION", "write", { title: "Minutes" }],
  ],
  onedrive: [
    ["ONE_DRIVE_ONEDRIVE_LIST_ITEMS", "automatic", { folder_id: "root" }], ["ONE_DRIVE_ONEDRIVE_FIND_FILE", "automatic", { name: "Minutes" }],
    ["ONE_DRIVE_GET_ITEM", "automatic", { item_id: "item-1" }], ["ONE_DRIVE_LIST_FOLDER_CHILDREN", "automatic", { use_me_drive: true, folder_path: "/Minutes" }],
    ["ONE_DRIVE_GET_ROOT", "automatic"], ["ONE_DRIVE_INVITE_USER_TO_ITEM", "share", { item_id: "item-1", roles: ["read"], recipients: [{ email: recipient }] }],
    ["ONE_DRIVE_CREATE_LINK", "share", { item_id: "item-1", type: "view", scope: "organization" }],
    ["ONE_DRIVE_ONEDRIVE_UPLOAD_FILE", "handoff", { file: { name: "notes.txt", mimetype: "text/plain", s3key: "fixture/notes.txt" }, conflict_behavior: "fail" }],
    ["ONE_DRIVE_UPDATE_DRIVE_ITEM_METADATA", "write", { item_id: "item-1", name: "Minutes.txt" }],
    ["ONE_DRIVE_MOVE_ITEM", "handoff", { itemId: "item-1", parentReference: { id: "folder-2" } }],
  ],
} satisfies Record<Exclude<AppId, DirectAppId>, Example[]>;

export const individuallyReviewedEdits = new Set([
  "GMAIL_CREATE_EMAIL_DRAFT", "GMAIL_UPDATE_DRAFT", "GMAIL_CREATE_FILTER", "OUTLOOK_CREATE_DRAFT", "OUTLOOK_UPDATE_DRAFT",
]);
