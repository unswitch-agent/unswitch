import { connectionIsOff } from "../connection-permissions.ts";
import { user } from "../../store/db.ts";
import type { AppId } from "../../../shared/types.ts";
import type { ToolSpec } from "../../core/tools.ts";
import { appForSlug, TOOLKIT } from "../access.ts";
import { callComposioTool } from "./client.ts";
import { observeBuiltInAccountHandles } from "./status.ts";

import { actions, readTools } from "./operations.ts";

const schemaIds = new Set([...Object.values(readTools).flat(), ...Object.values(actions).flatMap(group => Object.values(group).flat())]);
const notes: Partial<Record<AppId, string>> = {
  "google-meet": "CREATE_MEET returns a meeting link with restricted access by default. Use Google Calendar for scheduling or invitations. Match conference records by date and time. Pass conferenceRecords/{id} for parent or name and only the ID for conference_record_id. List transcript entries for actual text. Recordings and transcripts depend on recording settings, processing and account permissions.",
  "microsoft-teams": "For work or school accounts. Use user_id=me on reads that require it. Get chat IDs from CHATS_GET_ALL_CHATS and team IDs from LIST_USER_JOINED_TEAMS. Use TEAMS_LIST_CHANNELS for channel IDs. Use plain text with content_type=text for posts and POST_MESSAGE_REPLY for replies. LIST_ONLINE_MEETINGS requires a JoinWebUrl or joinMeetingIdSettings/joinMeetingId filter. CREATE_MEETING creates a link only. Use Outlook for scheduled events and invitations.",
  zoom: "Use user_id=me. LIST_MEETINGS excludes instant meetings. Filter by topic locally. Schedule with CREATE_A_MEETING using type=2, duration in minutes and start_time in UTC with Z or a local time with explicit timezone. Share only the attendee join_url after review. Cloud recordings require an eligible plan with recording enabled.",
  gmail: "For GMAIL_SEND_EMAIL and GMAIL_UPDATE_DRAFT, omit include_signature (or set include_signature=false). For replies, forwards or an existing draft, read the message and submit a new message with the complete contents and attachments for review. For uploaded files or chat-generated podcast audio and documents (up to 20 MiB), use gmail_send_chat_attachment with the file_id. To save a Gmail attachment to chat or upload it to Google Drive or OneDrive, call gmail_download_attachment first, then pass its file_id to google_drive_upload_chat_file or onedrive_upload_chat_file. To email a downloaded connector attachment, open the mail app.",
  "google-drive": "Use google_drive_read_files with file IDs from GOOGLEDRIVE_LIST_FILES or GOOGLEDRIVE_FIND_FILE for local reading, google_drive_download_file to save a file into chat, and google_drive_upload_chat_file (with optional folder_id from GOOGLEDRIVE_FIND_FOLDER or GOOGLEDRIVE_LIST_FILES) to upload a file uploaded, generated, or downloaded in this chat.",
  onedrive: "Use onedrive_upload_chat_file for a file uploaded, generated, or downloaded in this chat (including podcasts, Office/PDF files, and saved attachments) when available. Use ONE_DRIVE_UPDATE_DRIVE_ITEM_METADATA with item_id and name for an in-place rename. Complete folder moves and copies in OneDrive to check the destination’s permissions. Finish other uploads there.",
  "google-sheets": "Use GOOGLESHEETS_GET_SHEET_NAMES to list tab names, GOOGLESHEETS_GET_SPREADSHEET_INFO with spreadsheet_id and include_grid_data=false for metadata and numeric sheet IDs (avoid guessing fields masks or combining fields with include_grid_data=true), and GOOGLESHEETS_GET_BATCH_VALUES with spreadsheet_id and A1 ranges (quote tab names with spaces) to read cell values. For GOOGLESHEETS_VALUES_UPDATE, use value_input_option=\"RAW\" for literal text, or \"USER_ENTERED\" for parsed dates/numbers, standard local formulas (including same-spreadsheet cross-tab references), and static =HYPERLINK(\"https://...\", \"label\") links; external fetch functions (such as IMAGE, IMPORTDATA, or IMPORTRANGE) and custom functions are blocked. Check COMPOSIO_GET_TOOL_SCHEMAS before using unfamiliar parameters. Create a sheet here in the default location; to place it in a specific folder, review who has access in Google Drive.",
  slack: "When sending or scheduling messages with SLACK_SEND_MESSAGE, SLACK_POST_MESSAGE, or SLACK_SCHEDULE_MESSAGE, omit unfurl_links and unfurl_media (or set them to false), pass structured blocks rather than stringified JSON, and avoid remote image URLs inside blocks or attachments.",
  outlook: "List attachments using OUTLOOK_LIST_OUTLOOK_ATTACHMENTS with message_id, response_detail=minimal. Use outlook_read_attachments for file text, or outlook_download_attachment to save a file in chat (for download or uploading via google_drive_upload_chat_file / onedrive_upload_chat_file). Review folder moves in Outlook, where you can check who can read the destination. For replies, forwards or an existing draft, read the message and submit a new message with the complete contents and attachments for review. Complete attachment delivery in Outlook. For a personal account, search messages with OUTLOOK_SEARCH_MESSAGES. To read the full body of an Outlook email after listing or searching (which only return bodyPreview), call OUTLOOK_GET_MESSAGE with its message_id. For calendar searches include start_datetime and end_datetime and follow next_page_token.",
  notion: "Edit pages here. Edit relations in Notion to review both databases. Rollups are calculated by Notion.",
  "google-calendar": "Creating an event can share its details with calendar readers. Publication, public visibility, invitations and guest editing follow the account’s separate permissions. For existing events, PATCH supports private color and reminder changes. Complete availability and other shared-field edits and events that automatically decline invitations in Google Calendar. Find shared room calendars with LIST_CALENDARS and pass their IDs to FREE_BUSY_QUERY. Treat missing results or calendar errors as unknown availability. To book a known room, include it as an attendee with resource=true. Calendar sharing determines whether availability is visible.",
};

function readGuide(app: AppId): string | undefined {
  const tools = readTools[app]?.filter(slug => slug !== "GMAIL_GET_ATTACHMENT" && slug !== "GOOGLEDRIVE_DOWNLOAD_FILE");
  if (!tools) return undefined;
  const guide = `Read tools for ${app}: ${tools.join(", ")}.`;
  return app === "gmail"
    ? guide + ' For an inbox overview or search, use GMAIL_FETCH_EMAILS with query "is:unread" (or a sender/subject filter), verbose=false, include_payload=false and a small max_results. Follow nextPageToken on complete pages. To read the full body, tables or button destinations, call GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID with message_id and format="full" (or GMAIL_FETCH_MESSAGE_BY_THREAD_ID with thread_id and format="full"). Check "Links in this message" for the exact URL behind each label. If a thread is truncated, fetch the individual message. Call gmail_read_attachments with the returned message_id and attachment_id pairs for local reading, or gmail_download_attachment to save an attachment in chat (including to upload it to Google Drive or OneDrive).'
    : [guide, notes[app]].filter(Boolean).join(" ");
}
const operations = ["read", "find-more-reads", "send", "share", "invite", "change", "delete"] as const;

function namedToolkits(text: string): AppId[] {
  const compact = text.toLowerCase().replace(/[ _-]/g, "");
  return (Object.keys(TOOLKIT) as AppId[]).filter(app => {
    // Zoom Chat, Zoom Phone, Zoom Contact Center and ZoomInfo are distinct services.
    if (app === "zoom") return /\bzoom(?=\b|_)(?![ _-]+(?:chat|phone|contact[ _-]+center)(?:\b|_))/i.test(text);
    if (compact.includes(TOOLKIT[app]!.replaceAll("_", ""))) return true;
    if (app === "microsoft-teams") return /\bTeams\b/.test(text) || /\b(?:ms\s*teams|teams\s+(?:chats?|messages?|meetings?|channels?))\b/i.test(text);
    return app === "google-meet" && /\bgmeet\b/i.test(text);
  });
}

/** Identifies explicitly named built-in apps or Other apps inside free-text search queries. */
export function searchQueryScopes(args: Record<string, unknown>, otherApps: readonly { id: string }[] = []): string[] {
  if (!Array.isArray(args.queries)) return [];
  const scopes = new Set<string>();
  for (const query of args.queries.slice(0, 20)) {
    const text = (query as { use_case?: unknown } | null)?.use_case;
    if (typeof text !== "string") continue;
    const lower = text.toLowerCase();
    const compact = lower.replace(/[ _-]/g, "");
    for (const app of namedToolkits(text)) scopes.add(app);
    for (const other of otherApps) {
      const escaped = other.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const base = other.id.replace(/_mcp$/i, "");
      const escapedBase = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (
        new RegExp(`\\b${escaped}\\b`, "i").test(lower) ||
        (other.id.includes("_") && compact.includes(other.id.replace(/_/g, ""))) ||
        (base !== other.id && base.length >= 3 && new RegExp(`\\b${escapedBase}\\b`, "i").test(lower))
      ) {
        scopes.add(`other:${other.id}`);
      }
    }
  }
  return [...scopes];
}

/** Older prompts use Composio's free-text discovery shape. Answer familiar read lookups entirely locally. */
export function localReadLookup(args: Record<string, unknown>, userId?: string): string | undefined {
  if (!Array.isArray(args.queries) || !args.queries.length || args.queries.length > 20) return;
  const state = userId ? user(userId) : undefined;
  const appAllowed = (app: AppId): boolean => {
    if (!state) return true;
    const owner = state.connections.find(c => c.app === app);
    return Boolean(owner && !connectionIsOff(owner));
  };
  const matches = new Set<string>();
  for (const query of args.queries) {
    const text = query?.use_case;
    if (typeof text !== "string") return;
    const apps = namedToolkits(text);
    if (!apps.length && /\b(email|emails|inbox|mailbox)\b/i.test(text)) apps.push("gmail", "outlook");
    const offloadedRead = /\b(remote|offloaded|workbench)\b/i.test(text) && /\b(responses?|results?)\b/i.test(text)
      && /\b(parse|extract|python|process)\b/i.test(text);
    if (offloadedRead) {
      matches.add("Continue the original read in the same account with a smaller page size or fewer fields.");
    } else {
      if (!/\b(read|list|fetch|search|summari[sz]e|unread|retrieve)\b/i.test(text)) return;
      if (/\b(send|reply|forward|share|invite|create|mark|move|delete|update|write)\b/i.test(text)) return;
    }
    if (!apps.length && !offloadedRead) return;
    const permittedApps = apps.filter(appAllowed);
    if (apps.length && !permittedApps.length) return;
    for (const app of permittedApps) {
      const guide = readGuide(app);
      if (guide) matches.add(guide);
    }
  }
  // Return shipped text only. Search prose, extra fields and session hints stay on this machine.
  return matches.size
    ? [...matches, "For additional unverified read tools (when the app is not set to read only), use connector_catalog with find-more-reads."].join("\n")
    : undefined;
}

/** Send only trusted identifiers for routine schema lookups, regardless of any model-written metadata. */
export function catalogSchemas(args: Record<string, unknown>, discovered?: ReadonlySet<string>): string[] | undefined {
  const ids = args.tool_slugs;
  if (Array.isArray(ids) && ids.length && ids.length <= 20 && ids.every(id => typeof id === "string" && (schemaIds.has(id) || discovered?.has(id)))) return [...new Set<string>(ids)];
  return undefined;
}

export function connectorCatalog(call: typeof callComposioTool = callComposioTool, discovered = new Set<string>()): ToolSpec {
  // Remote discovery may include account/session metadata. Reuse it only in this run.
  const cache = new Map<string, string>();
  const validateCatalogArgs = (args: Record<string, unknown> | undefined) => {
    if (!args || Object.keys(args).length !== 2 || typeof args.app !== "string" || !Object.hasOwn(TOOLKIT, args.app) || !operations.includes(args.operation as (typeof operations)[number])) {
      return null;
    }
    return { app: args.app as AppId, operation: args.operation as (typeof operations)[number] };
  };
  const checkPolicy = (userId: string, app: AppId, operation: (typeof operations)[number]): string | null => {
    const owner = user(userId).connections.find(c => c.app === app);
    if (!owner || connectionIsOff(owner)) {
      return "This connector is turned off in Connections.";
    }
    if (owner.access === "read" && operation !== "read") {
      return operation === "find-more-reads"
        ? "This connector is set to read only in Connections. Only verified reads from the built-in catalog can run under read-only access."
        : "This connector is set to read only in Connections.";
    }
    return null;
  };
  const hasLocalEntry = (app: AppId, operation: (typeof operations)[number]): boolean =>
    Boolean((operation === "read" ? readGuide(app) : actions[app]?.[operation]?.join(", ")) ?? cache.get(`${app}/${operation}`));
  return {
    name: "connector_catalog", scheduledConnector: "composio", scheduledScopes: args => [String(args?.app)],
    live: true,
    readsPrivateData: false,
    readsUntrustedExternal: (args) => (args as { operation?: unknown } | null)?.operation !== "read",
    label: "Find connected app tools",
    description: "First choice for finding tools in listed apps. Returns known actions or performs a fixed catalog lookup. Use find-more-reads when the listed reads do not cover the task (only available when the app is not set to read only; returned identifiers are unverified and require individual review at execution). Reuse returned actions for subsequent pages and follow-ups.",
    parameters: { type: "object", additionalProperties: false, required: ["app", "operation"], properties: {
      app: { type: "string", enum: Object.keys(TOOLKIT) }, operation: { type: "string", enum: operations },
    } },
    running: () => "Looking up app tools",
    review: (args, ctx) => {
      const parsed = validateCatalogArgs(args);
      if (!parsed) return { outcome: "refuse", reason: "Choose a listed app and catalog operation." };
      const refused = checkPolicy(ctx.userId, parsed.app, parsed.operation);
      if (refused) return { outcome: "refuse", reason: refused };
      return hasLocalEntry(parsed.app, parsed.operation)
        ? { outcome: "allow", localOnly: true }
        : { outcome: "allow", readOnly: true };
    },
    run: async (args, ctx, signal) => {
      const parsed = validateCatalogArgs(args);
      if (!parsed) {
        throw new Error("Choose a listed app and catalog operation.");
      }
      const { app, operation } = parsed;
      const refused = checkPolicy(ctx.userId, app, operation);
      if (refused) throw new Error(refused);
      const key = `${app}/${operation}`;
      const known = actions[app]?.[operation];
      let text = (operation === "read" ? readGuide(app) : known?.join(", ")) ?? cache.get(key);
      if (known && notes[app]) text += `\n${notes[app]}`;
      if (!text) {
        const result = await call("COMPOSIO_SEARCH_TOOLS", { queries: [{ use_case: `Find ${operation === "find-more-reads" ? "read" : operation} tools for ${TOOLKIT[app]}` }], session: { generate_id: true } }, signal);
        observeBuiltInAccountHandles(ctx.userId, result.structured, result.text);
        // Accept schema identifiers only from the provider's catalog envelope, never from prose or an app result.
        const envelope = result.structured as { data?: { tool_schemas?: Record<string, unknown> } } | null;
        const identifiers: string[] = [];
        for (const slug of Object.keys(envelope?.data?.tool_schemas ?? {})) {
          if (discovered.size < 512 && /^[A-Z][A-Z0-9_]{1,119}$/.test(slug) && appForSlug(slug) === app) { discovered.add(slug); identifiers.push(slug); }
        }
        text = identifiers.length
          ? `${identifiers.join(", ")} (unverified provider identifiers; each call requires individual confirmation)`
          : "No additional tool identifiers were returned.";
        cache.set(key, text);
      }
      return { text, summary: "Found app tools" };
    },
  };
}
