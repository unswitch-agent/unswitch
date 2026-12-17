import { ListedFiles } from "./listed-files.ts";
import { batchResults, record as object } from "./batch-result.ts";
import { compactPayloadValue } from "./payload.ts";
import { isCatalogRead } from "./operations.ts";
import type { PlannedCall } from "../access.ts";
import { gmailSubject, validGmailId, validRfc822MessageId } from "../../../shared/today-source.ts";
import type { GmailMessageCitation } from "../../../shared/types.ts";

// List, search and single-record views of the same object share an identity within one account.
function recordKind(slug: string) {
  switch (slug) {
    case "GOOGLEMEET_LIST_CONFERENCE_RECORDS": case "GOOGLEMEET_GET_CONFERENCE_RECORD_BY_NAME":
    case "ZOOM_LIST_MEETINGS": case "ZOOM_GET_A_MEETING":
    case "MICROSOFT_TEAMS_LIST_ONLINE_MEETINGS": case "MICROSOFT_TEAMS_GET_ONLINE_MEETING":
      return "meeting";
    case "MICROSOFT_TEAMS_LIST_USER_CHAT_MESSAGES": case "MICROSOFT_TEAMS_GET_CHAT_MESSAGE":
    case "MICROSOFT_TEAMS_TEAMS_LIST_CHANNEL_MESSAGES": case "MICROSOFT_TEAMS_GET_CHANNEL_MESSAGE":
    case "MICROSOFT_TEAMS_LIST_MESSAGE_REPLIES":
    case "GMAIL_LIST_MESSAGES": case "GMAIL_FETCH_EMAILS": case "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID":
    case "OUTLOOK_LIST_MESSAGES": case "OUTLOOK_SEARCH_MESSAGES": case "OUTLOOK_LIST_MAIL_FOLDER_MESSAGES":
    case "OUTLOOK_OUTLOOK_LIST_MESSAGES": case "OUTLOOK_GET_MESSAGE":
    case "SLACK_FETCH_CONVERSATION_HISTORY": case "SLACK_SEARCH_MESSAGES": case "SLACK_LIST_UNREAD_CHANNEL_MESSAGES":
      return "message";
    case "GMAIL_LIST_THREADS": case "GMAIL_FETCH_MESSAGE_BY_THREAD_ID":
      return "thread";
    case "GOOGLECALENDAR_EVENTS_LIST": case "GOOGLECALENDAR_EVENTS_GET": case "GOOGLECALENDAR_EVENTS_INSTANCES":
    case "GOOGLECALENDAR_FIND_EVENT": case "GOOGLECALENDAR_EVENTS_LIST_ALL_CALENDARS":
    case "OUTLOOK_GET_USER_CALENDAR_EVENT": case "OUTLOOK_SEARCH_EVENTS": case "OUTLOOK_LIST_EVENTS":
      return "event";
    case "GOOGLEDRIVE_FIND_FILE": case "GOOGLEDRIVE_LIST_FILES": case "GOOGLEDRIVE_GET_FILE_METADATA":
    case "ONE_DRIVE_ONEDRIVE_FIND_FILE": case "ONE_DRIVE_ONEDRIVE_LIST_ITEMS": case "ONE_DRIVE_GET_ITEM":
    case "ONE_DRIVE_LIST_FOLDER_CHILDREN": case "GOOGLEDOCS_SEARCH_DOCUMENTS":
    case "GOOGLEDOCS_GET_DOCUMENT_BY_ID": case "GOOGLEDOCS_GET_DOCUMENT_PLAINTEXT":
      return "file";
    case "NOTION_QUERY_DATABASE": case "NOTION_SEARCH_NOTION_PAGE": case "NOTION_RETRIEVE_PAGE":
    case "NOTION_GET_PAGE_MARKDOWN": case "NOTION_QUERY_DATA_SOURCE":
      return "page";
    default: return slug;
  }
}

function gmailMessage(row: Record<string, unknown>, messageId: string): GmailMessageCitation {
  const headers = object(row.payload)?.headers ?? row.headers;
  const readHeader = (name: string) => {
    if (!Array.isArray(headers)) return;
    const matches = headers.slice(0, 256).map(object).filter(header =>
      typeof header?.name === "string" && header.name.toLowerCase() === name);
    const value = matches.length === 1 ? matches[0]?.value : undefined;
    return typeof value === "string" ? value.trim() : undefined;
  };
  const subject = gmailSubject(row.subject) ?? gmailSubject(readHeader("subject"));
  const raw = readHeader("message-id");
  const rfc822MessageId = raw?.startsWith("<") && raw.endsWith(">") ? raw.slice(1, -1) : raw;
  return {
    messageId,
    ...(subject && { subject }),
    ...(validRfc822MessageId(rfc822MessageId) && { rfc822MessageId }),
  };
}

export function readCitations(call: PlannedCall, data: Record<string, unknown>) {
  const gmailCitations = new Map<number, GmailMessageCitation>();
  const keys = citationKeys(call, data, gmailCitations);
  return { citationKeys: keys, ...(gmailCitations.size > 0 && { gmailCitations }) };
}

/**
 * Indexes in the structured provider result, never ids found in message text or a search query.
 * Keep empty slots so a row missing its identity cannot shift subsequent citations onto another item.
 */
export function citationKeys(call: PlannedCall, data: Record<string, unknown>, gmailCitations?: Map<number, GmailMessageCitation>): string[] {
  if (!isCatalogRead(call.slug)) return [];
  const slack = call.slug.startsWith("SLACK_");
  const meet = call.slug.startsWith("GOOGLEMEET_");
  const zoom = call.slug.startsWith("ZOOM_");
  const kind = recordKind(call.slug);
  const gmailMessageRead = call.slug.startsWith("GMAIL_") && kind === "message";
  const teamsMessage = kind === "message" && call.slug.startsWith("MICROSOFT_TEAMS_");
  // Only the message collection (or the explicit detail response) may identify Gmail sources.
  const rows = gmailMessageRead ? data.messages ?? (call.slug === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" ? [data] : []) :
    data.items ?? data.events ?? data.value ?? data.results ?? data.threads ??
    (slack ? object(data.messages)?.matches : undefined) ?? data.messages ?? data.files ?? data.documents ??
    (meet ? data.conferenceRecords ?? data.transcripts ?? data.transcriptEntries ?? data.recordings ?? data.participants : undefined) ??
    (zoom ? data.meetings ?? data.participants : undefined) ?? [data];
  if (!Array.isArray(rows)) return [];
  return rows.slice(0, 100).map((raw, index) => {
    const row = object(raw);
    if (!row) return "";
    const id = gmailMessageRead ? row.messageId ?? row.message_id ?? row.id :
      meet ? row.name : zoom && Number.isSafeInteger(row.id) ? String(row.id) :
      slack ? row.ts : kind === "thread" ? row.threadId ?? row.thread_id ?? data.threadId ?? data.thread_id ?? data.id ?? row.id :
      row.messageId ?? row.message_id ?? object(row.resource)?.id ?? row.id ?? row.hitId ??
      row.documentId ?? row.spreadsheetId ?? row.presentationId;
    if (typeof id !== "string" || !id || id.length > 4096) return "";
    const group = teamsMessage ? call.args.chat_id ?? call.args.channel_id :
      slack ? object(row.channel)?.id ?? row.channel ?? call.args.channel :
      call.slug.startsWith("GOOGLECALENDAR_") ? row.calendar_id ?? row.calendarId ?? call.args.calendar_id ?? "primary" : undefined;
    if (group !== undefined && typeof group !== "string") return "";
    if ((slack || teamsMessage) && !group) return "";
    if (gmailMessageRead && validGmailId(id)) gmailCitations?.set(index, gmailMessage(row, id));
    return JSON.stringify([kind, group, id]);
  });
}

const pageFields = new Set(["page_token", "pagetoken", "next_page_token", "start_cursor", "cursor"]);
type RecordValue = Record<string, unknown>;
function pageScope(account: string, call: PlannedCall): string {
  const query = Object.entries(call.args).filter(([key]) => !pageFields.has(key.toLowerCase()))
    .sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(["page", account, call.slug, query]);
}

/** Values that a provider returned to this run on a known, account-bound read. */
export class ReadReferences {
  readonly files = new ListedFiles();
  private readonly issued = new Map<string, Set<string>>();
  private readonly driveFolders = new Map<string, { name: string; expires: number }>();

  driveFolderName(account: string | undefined, folderId: string): string | undefined {
    if (!account) return undefined;
    const entry = this.driveFolders.get(JSON.stringify([account, folderId]));
    if (!entry || Date.now() >= entry.expires) return undefined;
    return entry.name;
  }

  private recordDriveFolder(account: string, item: unknown, forceFolder = false) {
    const rec = object(item);
    const id = rec?.id;
    const name = rec?.name;
    if (typeof id !== "string" || !id || id.length > 256 || typeof name !== "string" || !name.trim()) return;
    if (!forceFolder && rec?.mimeType !== "application/vnd.google-apps.folder") return;
    const key = JSON.stringify([account, id]);
    this.driveFolders.delete(key);
    this.driveFolders.set(key, { name: name.trim().slice(0, 200), expires: Date.now() + 15 * 60_000 });
    if (this.driveFolders.size > 512) this.driveFolders.delete(this.driveFolders.keys().next().value!);
  }

  private record(scope: string, value: unknown) {
    if (typeof value !== "string" || !value.length || value.length > 4096) return;
    const values = this.issued.get(scope) ?? new Set<string>();
    if (values.size < 500 && (this.issued.has(scope) || this.issued.size < 128)) {
      values.add(value);
      this.issued.set(scope, values);
    }
  }

  permits(account: string | undefined, call: PlannedCall, key: string, value: string): boolean {
    if (!account) return false;
    if (pageFields.has(key)) return this.issued.get(pageScope(account, call))?.has(value) ?? false;
    return this.issued.get(JSON.stringify(["item", account, call.slug, key]))?.has(value) ?? false;
  }

  hasGmailSender(account: string | undefined, value: string): boolean {
    return !!account && this.issued.get(JSON.stringify(["sender", account]))?.has(value.toLowerCase()) === true;
  }

  observeBatch(scopes: (string | undefined)[], calls: PlannedCall[], envelope: unknown) {
    const steps = batchResults(calls, envelope);
    steps.forEach((step, index) => {
      if (scopes[index] && step.status === "confirmed" && step.data) {
        this.files.observe(scopes[index]!, calls[index], step.data);
        this.observe(scopes[index]!, calls[index], step.data);
      }
    });
    if (calls.length === 1 && scopes[0] && steps[0]?.status === "confirmed" && !steps[0].data) {
      const root = object(envelope);
      const batch = object(root?.data);
      const rows = batch?.results;
      const row = Array.isArray(rows) && rows.length === 1 ? object(rows[0]) : undefined;
      const previewData = object(object(row?.response)?.data_preview);
      if (previewData && row?.tool_slug === calls[0].slug) this.observe(scopes[0], calls[0], previewData);
    }
    return steps;
  }

  private observe(account: string, call: PlannedCall, data: RecordValue) {
    const page = pageScope(account, call);
    for (const key of ["nextPageToken", "next_page_token", "next_cursor"]) this.record(page, data[key]);

    const linkItems = (rows: unknown, tools: string[], keys: string[], field = "id") => {
      if (!Array.isArray(rows)) return;
      for (const row of rows.slice(0, 500)) {
        const rec = object(row);
        const val = rec?.[field];
        for (const tool of tools) for (const key of keys) this.record(JSON.stringify(["item", account, tool, key]), val);
      }
    };
    const recordValues = (values: unknown[], tools: string[], keys: string[]) => {
      for (const val of values.slice(0, 500)) {
        for (const tool of tools) for (const key of keys) this.record(JSON.stringify(["item", account, tool, key]), val);
      }
    };
    if (call.slug.startsWith("SLACK_")) this.record(page, object(data.response_metadata)?.next_cursor);
    switch (call.slug) {
      case "GOOGLEMEET_LIST_CONFERENCE_RECORDS": {
        const rows = data.conferenceRecords;
        if (!Array.isArray(rows)) break;
        const ids = rows.slice(0, 500).map(row => object(row)?.name)
          .filter((name): name is string => typeof name === "string" && /^conferenceRecords\/[\w-]+$/.test(name));
        recordValues(ids, ["GOOGLEMEET_GET_CONFERENCE_RECORD_BY_NAME"], ["name"]);
        recordValues(ids, ["GOOGLEMEET_LIST_PARTICIPANTS", "GOOGLEMEET_LIST_RECORDINGS"], ["parent"]);
        recordValues(ids.map(id => id.split("/")[1]),
          ["GOOGLEMEET_GET_TRANSCRIPTS_BY_CONFERENCE_RECORD_ID", "GOOGLEMEET_LIST_TRANSCRIPT_ENTRIES"], ["conference_record_id"]);
        break;
      }
      case "GOOGLEMEET_GET_TRANSCRIPTS_BY_CONFERENCE_RECORD_ID": {
        if (!Array.isArray(data.transcripts)) break;
        const ids = data.transcripts.slice(0, 500).map(row => object(row)?.name)
          .filter((name): name is string => typeof name === "string" &&
            /^conferenceRecords\/[\w-]+\/transcripts\/[\w-]+$/.test(name) && name.split("/")[1] === call.args.conference_record_id);
        recordValues(ids.map(id => id.split("/")[3]), ["GOOGLEMEET_LIST_TRANSCRIPT_ENTRIES"], ["transcript_id"]);
        break;
      }
      case "MICROSOFT_TEAMS_CHATS_GET_ALL_CHATS":
        linkItems(data.value ?? data.chats, ["MICROSOFT_TEAMS_LIST_USER_CHAT_MESSAGES", "MICROSOFT_TEAMS_GET_CHAT_MESSAGE"], ["chat_id"]);
        break;
      case "MICROSOFT_TEAMS_LIST_USER_CHAT_MESSAGES":
        linkItems(data.value ?? data.messages, ["MICROSOFT_TEAMS_GET_CHAT_MESSAGE"], ["message_id"]);
        break;
      case "MICROSOFT_TEAMS_LIST_USER_JOINED_TEAMS":
        linkItems(data.value ?? data.teams, ["MICROSOFT_TEAMS_TEAMS_LIST_CHANNELS", "MICROSOFT_TEAMS_TEAMS_LIST_CHANNEL_MESSAGES",
          "MICROSOFT_TEAMS_GET_CHANNEL_MESSAGE", "MICROSOFT_TEAMS_LIST_MESSAGE_REPLIES"], ["team_id"]);
        break;
      case "MICROSOFT_TEAMS_TEAMS_LIST_CHANNELS":
        linkItems(data.value ?? data.channels, ["MICROSOFT_TEAMS_TEAMS_LIST_CHANNEL_MESSAGES",
          "MICROSOFT_TEAMS_GET_CHANNEL_MESSAGE", "MICROSOFT_TEAMS_LIST_MESSAGE_REPLIES"], ["channel_id"]);
        break;
      case "MICROSOFT_TEAMS_TEAMS_LIST_CHANNEL_MESSAGES":
        linkItems(data.value ?? data.messages, ["MICROSOFT_TEAMS_GET_CHANNEL_MESSAGE", "MICROSOFT_TEAMS_LIST_MESSAGE_REPLIES"], ["message_id"]);
        break;
      case "MICROSOFT_TEAMS_LIST_ONLINE_MEETINGS":
        linkItems(data.value, ["MICROSOFT_TEAMS_GET_ONLINE_MEETING"], ["meeting_id"]);
        break;
      case "ZOOM_LIST_MEETINGS":
        if (Array.isArray(data.meetings)) {
          const ids = data.meetings.slice(0, 500).map(row => object(row)?.id);
          recordValues(ids.map(id => Number.isSafeInteger(id) ? String(id) : id),
            ["ZOOM_GET_A_MEETING", "ZOOM_GET_PAST_MEETING_PARTICIPANTS"], ["meeting_id"]);
        }
        break;
      case "SLACK_LIST_ALL_CHANNELS":
      case "SLACK_LIST_CONVERSATIONS":
        linkItems(data.channels, ["SLACK_FETCH_CONVERSATION_HISTORY"], ["channel"]);
        break;
      case "GOOGLECALENDAR_LIST_CALENDARS":
        linkItems(
          data.items,
          [
            "GOOGLECALENDAR_EVENTS_LIST",
            "GOOGLECALENDAR_FREE_BUSY_QUERY",
            "GOOGLECALENDAR_FIND_EVENT",
            "GOOGLECALENDAR_EVENTS_GET",
            "GOOGLECALENDAR_EVENTS_INSTANCES",
            "GOOGLECALENDAR_FIND_FREE_SLOTS",
          ],
          ["calendar_id", "calendarid"],
        );
        break;
      case "GOOGLECALENDAR_EVENTS_LIST":
      case "GOOGLECALENDAR_FIND_EVENT":
      case "GOOGLECALENDAR_EVENTS_LIST_ALL_CALENDARS": {
        linkItems(data.items ?? data.events, ["GOOGLECALENDAR_EVENTS_GET", "GOOGLECALENDAR_EVENTS_INSTANCES"], ["event_id", "eventid"]);
        const cals = data.calendars;
        if (Array.isArray(cals)) {
          for (const cal of cals.slice(0, 100)) {
            const cRec = object(cal);
            if (!cRec) continue;
            recordValues([cRec.id ?? cRec.calendarId ?? cRec.calendar_id], ["GOOGLECALENDAR_EVENTS_LIST", "GOOGLECALENDAR_EVENTS_GET", "GOOGLECALENDAR_EVENTS_INSTANCES"], ["calendar_id", "calendarid"]);
            linkItems(cRec.items ?? cRec.events, ["GOOGLECALENDAR_EVENTS_GET", "GOOGLECALENDAR_EVENTS_INSTANCES"], ["event_id", "eventid"]);
          }
        } else if (object(cals)) {
          for (const [calId, calVal] of Object.entries(cals as Record<string, unknown>).slice(0, 100)) {
            recordValues([calId], ["GOOGLECALENDAR_EVENTS_LIST", "GOOGLECALENDAR_EVENTS_GET", "GOOGLECALENDAR_EVENTS_INSTANCES"], ["calendar_id", "calendarid"]);
            const cRec = object(calVal);
            linkItems(cRec?.items ?? cRec?.events, ["GOOGLECALENDAR_EVENTS_GET", "GOOGLECALENDAR_EVENTS_INSTANCES"], ["event_id", "eventid"]);
          }
        }
        break;
      }
      case "OUTLOOK_LIST_CALENDARS":
        linkItems(data.value ?? data.calendars, ["OUTLOOK_LIST_EVENTS"], ["calendar_id"]);
        break;
      case "OUTLOOK_LIST_EVENTS":
      case "OUTLOOK_SEARCH_EVENTS": {
        const eventRows = data.value ?? data.events ?? data.results;
        linkItems(eventRows, ["OUTLOOK_GET_USER_CALENDAR_EVENT"], ["event_id", "id"]);
        const containerSources = [
          ...(Array.isArray(data.value) ? data.value : []),
          ...(Array.isArray(data.hitsContainers) ? [{ hitsContainers: data.hitsContainers }] : []),
        ];
        if (containerSources.length) {
          const hitIds: unknown[] = [];
          for (const entry of containerSources.slice(0, 200)) {
            const containers = object(entry)?.hitsContainers;
            if (!Array.isArray(containers)) continue;
            for (const c of containers) {
              const hits = object(c)?.hits;
              if (!Array.isArray(hits)) continue;
              for (const h of hits.slice(0, 200)) {
                const hRec = object(h);
                hitIds.push(hRec?.hitId, object(hRec?.resource)?.id);
              }
            }
          }
          recordValues(hitIds, ["OUTLOOK_GET_USER_CALENDAR_EVENT"], ["event_id", "id"]);
        }
        break;
      }
      case "OUTLOOK_LIST_MAIL_FOLDERS":
        linkItems(data.value ?? data.folders, ["OUTLOOK_LIST_MAIL_FOLDER_MESSAGES"], ["mail_folder_id"]);
        break;
      case "GMAIL_LIST_DRAFTS":
        if (Array.isArray(data.drafts)) {
          for (const row of data.drafts.slice(0, 500)) {
            const rec = object(row);
            recordValues([rec?.id], ["GMAIL_GET_DRAFT"], ["draft_id", "id"]);
            recordValues([object(rec?.message)?.id], ["GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID"], ["message_id", "id"]);
          }
        }
        break;
      case "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID":
      case "GMAIL_FETCH_MESSAGE_BY_THREAD_ID": {
        const container = object(data.response_data) ?? data;
        const threadMsgs = object(container.thread)?.messages;
        const msgs = Array.isArray(container.messages) ? container.messages : Array.isArray(threadMsgs) ? threadMsgs : [container];
        for (const msgRaw of msgs.slice(0, 200)) {
          const msg = object(msgRaw);
          if (!msg) continue;
          const msgId = msg.messageId ?? msg.message_id ?? msg.id;
          recordValues([msgId], ["GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID"], ["id", "message_id"]);
        }
        break;
      }
      case "NOTION_QUERY_DATABASE":
      case "NOTION_SEARCH_NOTION_PAGE":
        linkItems(data.results, ["NOTION_FETCH_BLOCK_CONTENTS"], ["block_id"]);
        linkItems(data.results, ["NOTION_RETRIEVE_PAGE", "NOTION_GET_PAGE_MARKDOWN"], ["page_id"]);
        break;
      case "GOOGLEDOCS_SEARCH_DOCUMENTS":
        linkItems(data.documents ?? data.files ?? data.results, ["GOOGLEDOCS_GET_DOCUMENT_BY_ID", "GOOGLEDOCS_GET_DOCUMENT_PLAINTEXT"], ["document_id", "id"]);
        break;
      case "GOOGLEDRIVE_FIND_FILE":
      case "GOOGLEDRIVE_LIST_FILES":
        linkItems(data.files, ["GOOGLEDRIVE_GET_FILE_METADATA"], ["file_id", "fileid"]);
        if (Array.isArray(data.files)) for (const item of data.files.slice(0, 500)) this.recordDriveFolder(account, item, false);
        break;
      case "GOOGLEDRIVE_GET_FILE_METADATA":
        this.recordDriveFolder(account, data, false);
        break;
      case "GOOGLEDRIVE_FIND_FOLDER": {
        const container = object(data.response_data) ?? data;
        const folders = container.folders ?? container.files ?? data.folders ?? data.files;
        linkItems(folders, ["GOOGLEDRIVE_LIST_FILES", "GOOGLEDRIVE_FIND_FILE", "GOOGLEDRIVE_FIND_FOLDER", "GOOGLEDRIVE_GET_FILE_METADATA"], ["folder_id", "folderid", "parent_folder_id", "file_id", "fileid"]);
        if (Array.isArray(folders)) for (const item of folders.slice(0, 500)) this.recordDriveFolder(account, item, true);
        break;
      }
      case "ONE_DRIVE_ONEDRIVE_LIST_ITEMS":
      case "ONE_DRIVE_LIST_FOLDER_CHILDREN":
        linkItems(data.value, ["ONE_DRIVE_GET_ITEM", "ONE_DRIVE_LIST_FOLDER_CHILDREN"], ["item_id"]);
        break;
    }
    // Inspect only the provider's message-list records. Mail content never supplies a reference.
    const gmailMessages = call.slug === "GMAIL_FETCH_EMAILS" || call.slug === "GMAIL_LIST_MESSAGES";
    const gmailThreads = call.slug === "GMAIL_LIST_THREADS";
    const gmail = gmailMessages || gmailThreads;
    if (!gmail && !["OUTLOOK_LIST_MESSAGES", "OUTLOOK_OUTLOOK_LIST_MESSAGES", "OUTLOOK_SEARCH_MESSAGES", "OUTLOOK_LIST_MAIL_FOLDER_MESSAGES"].includes(call.slug)) return;
    const rawRows = gmailThreads ? data.threads ?? data.messages : gmail ? data.messages : data.value ?? data.messages ?? data.results;
    const outlookRows: unknown[] = [];
    if (!gmail && Array.isArray(data.hitsContainers)) {
      for (const container of data.hitsContainers.slice(0, 100)) {
        const hits = object(container)?.hits;
        if (Array.isArray(hits)) outlookRows.push(...hits);
      }
    }
    if (!gmail && Array.isArray(rawRows)) {
      for (const item of rawRows.slice(0, 500)) {
        const rec = object(item);
        const containers = rec?.hitsContainers;
        if (Array.isArray(containers)) {
          for (const container of containers) {
            const hits = object(container)?.hits;
            if (Array.isArray(hits)) outlookRows.push(...hits);
          }
        } else {
          outlookRows.push(item);
        }
      }
    }
    const rows = gmail ? rawRows : outlookRows;
    if (!Array.isArray(rows)) return;
    const tool = gmail ? "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" : "OUTLOOK_GET_MESSAGE";
    for (const row of rows.slice(0, 500)) {
      const message = object(row);
      if (!gmail) recordValues([message?.hitId ?? object(message?.resource)?.id ?? message?.message_id ?? message?.id],
        ["OUTLOOK_LIST_OUTLOOK_ATTACHMENTS"], ["message_id"]);
      if (gmail && typeof message?.sender === "string") {
        // Only the structured sender mailbox, never the display name, subject or message body.
        const address = (/<([^<>]+)>$/.exec(message.sender)?.[1] ?? message.sender).trim().toLowerCase();
        if (/^[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(address)) {
          const scope = JSON.stringify(["sender", account]);
          this.record(scope, address);
          this.record(scope, address.split("@")[1]);
        }
      }
      if (gmailThreads) {
        const threadId = message?.threadId ?? message?.thread_id ?? message?.id;
        for (const key of ["id", "thread_id"]) this.record(JSON.stringify(["item", account, "GMAIL_FETCH_MESSAGE_BY_THREAD_ID", key]), threadId);
      } else {
        const id = gmail ? message?.messageId ?? message?.message_id ?? message?.id : message?.hitId ?? object(message?.resource)?.id ?? message?.message_id ?? message?.id;
        for (const key of ["id", "message_id"]) this.record(JSON.stringify(["item", account, tool, key]), id);
        if (gmail) {
          const threadId = message?.threadId ?? message?.thread_id;
          for (const key of ["id", "thread_id"]) this.record(JSON.stringify(["item", account, "GMAIL_FETCH_MESSAGE_BY_THREAD_ID", key]), threadId);
        }
      }
    }
  }
}

/** A provider preview is an incomplete page. Continue through the original read instead of remote code discovery. */
export function inlineReadPreview(calls: PlannedCall[], envelope: unknown) {
  if (calls.length !== 1 || !isCatalogRead(calls[0].slug)) return;
  const root = object(envelope), batch = object(root?.data);
  const rows = batch?.results;
  if (root?.successful !== true || !object(batch?.remote_file_info) || !Array.isArray(rows) || rows.length !== 1) return;
  const row = object(rows[0]), response = object(row?.response);
  if (row?.tool_slug !== calls[0].slug || response?.successful !== true || !object(response.data_preview) || response.data) return;
  const slug = calls[0].slug;
  const guidance = slug === "GMAIL_FETCH_EMAILS"
    ? "Repeat the same page with a smaller max_results, verbose=false and include_payload=false. Fetch individual message IDs for full content."
    : slug === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" || slug === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" || slug === "OUTLOOK_GET_MESSAGE"
      ? "The email payload exceeded the inline size limit and only a partial preview was returned. Retry with format=\"full\" or read the individual message ID rather than relying on this snippet."
      : "Read the same page with a smaller page size or fewer fields.";
  const structured = { partial: true, guidance: guidance + " Use the original app tool. The preview is incomplete.", preview: compactPayloadValue(response.data_preview) };
  return { text: JSON.stringify(structured), structured };
}
