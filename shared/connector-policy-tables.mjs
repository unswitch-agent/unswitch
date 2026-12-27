// Canonical zero-dependency declarative connector policy tables shared by runtime,
// browser UI (via shared/sensitive-changes.ts and shared/standing-grants.ts), and
// Rust/WASM policy code generation (scripts/generate-policy-rules.mjs).
// Plain ESM with zero node_modules imports so CI policy verification runs standalone.

const mail = ["gmail", "outlook", "icloud-mail", "yahoo-mail", "proton-mail", "imap-mail"];
const directMail = ["icloud-mail", "yahoo-mail", "proton-mail", "imap-mail"];
const calendars = ["google-calendar", "icloud-calendar", "caldav-calendar"];

export const SENSITIVE_CHANGES = {
  calendarPublish: { publishes: true, apps: [...calendars, "mac-calendar"], kind: "share", targeted: true },
  calendarPublic: { publishes: true, apps: ["google-calendar"], kind: "share", targeted: true },
  calendarInvite: { publishes: true, apps: calendars, kind: "invite", targeted: true },
  calendarPresence: { publishes: true, apps: ["google-calendar"], kind: "write", targeted: true },
  calendarGuestEdit: { publishes: true, apps: ["google-calendar"], kind: "share", targeted: true },
  calendarUpdate: { publishes: true, apps: ["icloud-calendar", "caldav-calendar", "mac-calendar"], kind: "write", targeted: true },
  calendarDelete: { publishes: true, apps: ["icloud-calendar", "caldav-calendar", "mac-calendar"], kind: "delete", targeted: true },
  sendMail: { publishes: true, apps: mail, kind: "send", targeted: true, targetRequired: true },
  postMessage: { publishes: true, apps: ["slack", "microsoft-teams"], kind: "send", targeted: true, targetRequired: true },
  createMeeting: { apps: ["google-meet", "microsoft-teams", "zoom"], kind: "write", targeted: false },
  openMeeting: { apps: ["google-meet", "microsoft-teams", "zoom"], kind: "share", targeted: false },
  draft: { apps: ["gmail", "outlook"], kind: "write", targeted: false },
  folderDraft: { publishes: true, apps: directMail, kind: "write", targeted: true },
  moveMail: { publishes: true, apps: directMail, kind: "share", targeted: true },
  junkMail: { publishes: true, apps: directMail, kind: "delete", targeted: true },
  trashMail: { publishes: true, apps: directMail, kind: "delete", targeted: true },
  deleteMail: { apps: mail, kind: "delete", targeted: false },
  labelFilter: { apps: ["gmail"], kind: "write", targeted: false },
  shareRead: { publishes: true, apps: ["google-drive", "onedrive", "dropbox"], kind: "share", targeted: true },
  shareEdit: { publishes: true, apps: ["google-drive", "onedrive", "dropbox"], kind: "share", targeted: true },
  orgViewLink: { publishes: true, apps: ["onedrive", "dropbox"], kind: "share", targeted: true },
  orgEditLink: { publishes: true, apps: ["onedrive", "dropbox"], kind: "share", targeted: true },
  publicViewLink: { publishes: true, apps: ["onedrive", "dropbox"], kind: "share", targeted: true },
  publicEditLink: { publishes: true, apps: ["onedrive", "dropbox"], kind: "share", targeted: true },
  changeShared: { publishes: true, apps: ["dropbox"], kind: "write", targeted: true },
  stopSharing: { apps: ["dropbox"], kind: "write", targeted: true },
  deleteFiles: { apps: ["dropbox"], kind: "delete", targeted: true },
  removeContent: { apps: ["google-docs", "google-slides"], kind: "delete", targeted: true },
  restorePage: { publishes: true, apps: ["notion"], kind: "share", targeted: true },
  archivePage: { apps: ["notion"], kind: "delete", targeted: true },
};

export const STANDING_GRANT_KINDS = ["write", "invite"];

export const CALENDAR_INVITE_SENSITIVE_ONLY_APPS = ["google-calendar", "icloud-calendar", "caldav-calendar"];

export const VERIFIED_SEARCH_READS_LIST = [
  "COMPOSIO_SEARCH_FETCH_URL_CONTENT",
  "COMPOSIO_SEARCH_WEB",
  "COMPOSIO_SEARCH_TAVILY_SEARCH",
];

// These names and examples ship with the runtime. Nothing here comes from chat content.
export const CATALOG_READ_TOOLS = {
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
};

export const CATALOG_ACTIONS = {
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
};

// Built-in catalog action slugs whose effective ActionKind (or unverified fallback) depends on request args.
export const DYNAMIC_CATALOG_SLUGS = {
  GMAIL_BATCH_MODIFY_MESSAGES: { declared: ["write", "delete"], unverified: ["write"] },
  GMAIL_ADD_LABEL_TO_EMAIL: { declared: ["write", "delete"], unverified: ["write"] },
  GMAIL_MODIFY_THREAD_LABELS: { declared: ["write", "delete"], unverified: ["write"] },
  GOOGLEDOCS_UPDATE_EXISTING_DOCUMENT: { declared: ["write", "delete"], unverified: ["write", "delete"] },
  GOOGLESLIDES_PRESENTATIONS_BATCH_UPDATE: { declared: ["write", "delete"], unverified: ["write", "delete"] },
  ZOOM_CREATE_A_MEETING: { declared: ["write", "invite"], unverified: [] },
  MICROSOFT_TEAMS_CREATE_MEETING: { declared: ["write", "share"], unverified: [] },
  GOOGLEMEET_CREATE_MEET: { declared: ["write", "share"], unverified: [] },
  GOOGLESHEETS_CREATE_GOOGLE_SHEET1: { declared: ["write", "share"], unverified: [] },
  NOTION_UPDATE_PAGE: { declared: ["write", "delete"], unverified: ["write"] },
  NOTION_UPDATE_ROW_DATABASE: { declared: ["write", "delete"], unverified: ["write"] },
  GOOGLECALENDAR_CREATE_EVENT: { declared: ["write", "invite", "share"], unverified: [] },
  GOOGLECALENDAR_PATCH_EVENT: { declared: ["write", "invite", "delete"], unverified: [] },
};

export const CLASSIFIER_VERBS = {
  DELETE: [
    "DELETE", "DELETES", "TRASH", "TRASHES", "REMOVE", "REMOVES", "CANCEL", "CANCELS", "EMPTY", "EMPTIES",
    "PURGE", "PURGES", "REVOKE", "REVOKES", "ARCHIVE", "ARCHIVES", "CLEAR", "CLEARS", "UNSHARE", "UNSHARES",
    "DESTROY", "DESTROYS", "WIPE", "WIPES", "ERASE", "ERASES",
  ],
  SEND: [
    "SEND", "SENDS", "REPLY", "FORWARD", "FORWARDS", "POST", "PUBLISH", "PUBLISHES",
    "SCHEDULE", "SCHEDULES", "BROADCAST", "BROADCASTS", "NOTIFY", "NOTIFIES",
  ],
  SHARE: ["SHARE", "SHARING", "GRANT", "GRANTS", "TRANSFER", "TRANSFERS"],
  SHARE_THING: ["PERMISSION", "PERMISSIONS", "COLLABORATOR", "COLLABORATORS", "LINK", "ACL", "ACCESS", "MEMBER", "MEMBERS", "PUBLIC", "ANYONE"],
  INVITE: ["INVITE", "INVITES"],
  INVITE_THING: ["ATTENDEE", "ATTENDEES", "GUEST", "GUESTS"],
  READ: ["GET", "LIST", "FIND", "SEARCH", "READ", "RETRIEVE", "DOWNLOAD", "CHECK", "LOOKUP", "COUNT", "VIEW", "SHOW", "DESCRIBE", "PREVIEW"],
  CHANGE: [
    "CREATE", "UPDATE", "PATCH", "INSERT", "ADD", "SET", "MAKE", "MODIFY", "MOVE", "COPY", "RENAME", "UPLOAD", "APPEND", "EDIT", "REPLACE", "MARK", "LABEL", "DRAFT", "IMPORT", "MERGE",
    "ENABLE", "DISABLE", "ACCEPT", "DECLINE", "RESPOND", "RSVP", "JOIN", "LEAVE", "WATCH", "STOP", "RESTORE", "UNTRASH", "STAR", "UNSTAR", "PIN", "UNPIN", "WRITE", "SAVE", "SUBMIT",
    "RUN", "EXECUTE", "EXEC", "EVAL", "SHELL", "SPAWN", "BASH", "SH", "CMD", "COMMAND", "TERMINAL", "SCRIPT", "CODE", "TRIGGER", "BATCH", "QUICK", "DUPLICATE", "COMPLETE", "REOPEN", "ASSIGN", "INVOKE",
    "KILL", "DROP", "TERMINATE", "TRUNCATE", "ALTER", "RESET", "RESTART", "REBOOT", "SHUTDOWN", "DEPLOY", "FOLLOW", "UNFOLLOW", "SUBSCRIBE", "UNSUBSCRIBE", "REREQUEST", "RERUN", "REDELIVER", "VOID", "REFUND", "CAPTURE", "CLOSE", "LOCK", "UNLOCK", "BLOCK", "UNBLOCK", "MUTE", "UNMUTE", "PAUSE", "RESUME", "CONFIRM", "DISCONNECT", "TRANSITION", "INSTALL", "UNINSTALL", "CHECKOUT", "PAY", "PURCHASE", "BUY", "SELL", "APPROVE", "REJECT", "NAVIGATE", "CLICK",
  ],
  LASTING: [
    "FILTER", "FILTERS", "FORWARDING", "RULE", "RULES", "VACATION", "AUTOREPLY", "AUTORESPONDER", "WEBHOOK", "WEBHOOKS", "DELEGATE", "DELEGATES", "SETTINGS", "SENDAS", "SUBSCRIPTION", "SUBSCRIPTIONS", "AUTOMATION", "WORKFLOW",
    "WATCH", "ALIAS", "ALIASES", "HOOK", "HOOKS", "TRIGGER", "TRIGGERS",
  ],
  JOINERS: ["AND", "THEN", "OR", "PLUS"],
};
