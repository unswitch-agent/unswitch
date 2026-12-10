import { batchResults, record as object } from "./batch-result.ts";
import { compactPayloadValue } from "./payload.ts";
import { isCatalogRead } from "./operations.ts";
import type { PlannedCall } from "../access.ts";

const pageFields = new Set(["page_token", "pagetoken", "next_page_token", "start_cursor", "cursor"]);
type RecordValue = Record<string, unknown>;
function pageScope(account: string, call: PlannedCall): string {
  const query = Object.entries(call.args).filter(([key]) => !pageFields.has(key.toLowerCase()))
    .sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(["page", account, call.slug, query]);
}

/** Values that a provider returned to this run on a known, account-bound read. */
export class ReadReferences {
  private readonly issued = new Map<string, Set<string>>();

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
      if (scopes[index] && step.status === "confirmed" && step.data) this.observe(scopes[index]!, calls[index], step.data);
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
        const msgs = Array.isArray(data.messages) ? data.messages : [data];
        const walkParts = (part: unknown, msgId: unknown, depth = 0) => {
          if (depth > 8 || !part || typeof part !== "object") return;
          const p = object(part);
          if (!p) return;
          const attId = object(p.body)?.attachmentId ?? object(p.body)?.attachment_id;
          if (attId !== undefined) {
            recordValues([attId], ["GMAIL_GET_ATTACHMENT"], ["attachment_id"]);
            recordValues([msgId], ["GMAIL_GET_ATTACHMENT"], ["message_id"]);
          }
          if (Array.isArray(p.parts)) {
            for (const child of p.parts) walkParts(child, msgId, depth + 1);
          }
        };
        for (const msgRaw of msgs.slice(0, 200)) {
          const msg = object(msgRaw);
          if (!msg) continue;
          const msgId = msg.messageId ?? msg.message_id ?? msg.id;
          recordValues([msgId], ["GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID"], ["id", "message_id"]);
          if (Array.isArray(msg.attachments)) {
            for (const att of msg.attachments) {
              const aRec = object(att);
              recordValues([aRec?.attachmentId ?? aRec?.attachment_id ?? aRec?.id], ["GMAIL_GET_ATTACHMENT"], ["attachment_id"]);
              recordValues([msgId], ["GMAIL_GET_ATTACHMENT"], ["message_id"]);
            }
          }
          walkParts(msg.payload, msgId);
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
        linkItems(data.files, ["GOOGLEDRIVE_GET_FILE_METADATA", "GOOGLEDRIVE_DOWNLOAD_FILE"], ["file_id", "fileid"]);
        break;
      case "GOOGLEDRIVE_FIND_FOLDER":
        linkItems(data.folders ?? data.files, ["GOOGLEDRIVE_LIST_FILES", "GOOGLEDRIVE_FIND_FILE", "GOOGLEDRIVE_GET_FILE_METADATA"], ["folder_id", "folderid", "file_id", "fileid"]);
        break;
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
