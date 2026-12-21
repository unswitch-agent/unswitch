import { notionPropertyEffect } from "./parameters.ts";
import { recipientSendScopes, type SensitiveScope } from "../../../shared/sensitive-changes.ts";
import { sameStandingGrant } from "../../../shared/standing-grants.ts";
import { documentBatchPolicy } from "./document-contract.ts";
import type { DisclosureTrustTarget } from "../../../shared/consent-registry.ts";
import type { ActionKind, AppId, SensitiveGrant } from "../../../shared/types.ts";

// Called only after the published shape and delivery restrictions have been checked.
// undefined is an ordinary operation; [] requires individual review with no reusable scope.
export function hostedChangeScopes(slug: string, args: Record<string, unknown>, kind: ActionKind): SensitiveScope[] | undefined {
  const only = (fields: string) => {
    const permitted = fields.split(" ");
    return Object.keys(args).every(key => permitted.includes(key));
  };
  const scope = (effect: SensitiveScope["effect"], target: unknown = null, spokenTarget?: string): SensitiveScope[] => [
    {
      effect,
      target: typeof target === "string" ? target : null,
      ...(spokenTarget ? { spokenTarget } : {}),
    },
  ];
  // A message permission names one channel or chat, never the whole workspace.
  const conversation = (...ids: unknown[]): SensitiveScope[] =>
    ids.every((id): id is string => typeof id === "string" && id.trim() !== "" && !id.includes("/")) ? scope("postMessage", ids.join("/")) : [];
  switch (slug) {
    case "SLACK_SEND_MESSAGE":
    case "SLACK_POST_MESSAGE":
    case "SLACK_SCHEDULE_MESSAGE":
      return only("channel thread_ts fallback_text markdown_text text blocks attachments parse link_names post_at unfurl_links unfurl_media reply_broadcast")
        ? conversation(args.channel) : [];
    case "MICROSOFT_TEAMS_TEAMS_POST_CHAT_MESSAGE":
      return only("chat_id content content_type subject locale importance") ? conversation(args.chat_id) : [];
    case "MICROSOFT_TEAMS_TEAMS_POST_CHANNEL_MESSAGE":
    case "MICROSOFT_TEAMS_POST_MESSAGE_REPLY":
      return only("team_id channel_id message_id content content_type subject summary locale importance")
        ? conversation(args.team_id, args.channel_id) : [];
    // A meeting that records, or that people can enter unapproved, is a separate promise from an ordinary one.
    case "GOOGLEMEET_CREATE_MEET": {
      const access = (args.config as { accessType?: unknown } | undefined)?.accessType;
      if (!only("config")) return [];
      return access === "RESTRICTED" ? scope("createMeeting") : access === "TRUSTED" || access === "OPEN" ? scope("openMeeting") : [];
    }
    case "MICROSOFT_TEAMS_CREATE_MEETING":
      if (!only("user_id subject start_date_time end_date_time record_automatically")) return [];
      return scope(args.record_automatically === false ? "createMeeting" : "openMeeting");
    case "ZOOM_CREATE_A_MEETING":
      if (!only("user_id topic agenda start_time timezone type duration settings__auto__recording settings__waiting__room settings__join__before__host settings__use__pmi")) return [];
      return scope(args.settings__waiting__room === true && args.settings__join__before__host === false &&
        args.settings__use__pmi === false && args.settings__auto__recording === "none" ? "createMeeting" : "openMeeting");
    case "GOOGLECALENDAR_CREATE_EVENT": {
      if (!only("calendar_id summary description location start_datetime end_datetime start_date end_date timezone event_duration_hour event_duration_minutes attendees guestsCanModify guestsCanInviteOthers guestsCanSeeOtherGuests recurrence visibility transparency send_updates eventType focusTimeProperties outOfOfficeProperties")) return [];
      if (args.send_updates !== undefined && !["all", "externalOnly", "none"].includes(String(args.send_updates))) return [];
      const calendar = args.calendar_id ?? "primary";
      // Only speak the trusted literal "primary"; opaque/model-supplied calendar IDs stay on the card (`F261`).
      const spokenCalendar = calendar === "primary" ? "primary" : undefined;
      const effects = scope(args.visibility === "public" ? "calendarPublic" : "calendarPublish", calendar, spokenCalendar);
      if (Array.isArray(args.attendees) && args.attendees.length || args.send_updates === "all" || args.send_updates === "externalOnly") effects.push(...scope("calendarInvite", calendar, spokenCalendar));
      if (args.eventType === "focusTime") effects.push(...scope("calendarPresence", calendar, spokenCalendar));
      if (args.guestsCanModify === true) effects.push(...scope("calendarGuestEdit", calendar, spokenCalendar));
      return effects;
    }
    case "GMAIL_SEND_EMAIL":
      return only("user_id recipient_email extra_recipients cc bcc subject body is_html include_signature") && args.include_signature === false
        ? recipientSendScopes([args.recipient_email, args.extra_recipients, args.cc, args.bcc])
        : [];
    case "OUTLOOK_SEND_EMAIL":
      return only("user_id to to_name cc_emails bcc_emails subject body is_html save_to_sent_items") && args.save_to_sent_items !== false
        ? recipientSendScopes([args.to, args.cc_emails, args.bcc_emails])
        : [];
    case "OUTLOOK_UPDATE_EMAIL":
      if (only("user_id message_id is_read categories flag importance inference_classification")) return;
      return only("user_id message_id subject body reply_to to_recipients cc_recipients bcc_recipients") ? scope("draft") : [];
    case "OUTLOOK_UPDATE_DRAFT":
      return only("user_id message_id subject body reply_to to_recipients cc_recipients bcc_recipients") ? scope("draft") : [];
    case "OUTLOOK_CREATE_DRAFT":
      return only("user_id subject body is_html to_recipients cc_recipients bcc_recipients") ? scope("draft") : [];
    case "GMAIL_CREATE_EMAIL_DRAFT":
    case "GMAIL_UPDATE_DRAFT":
      return only("user_id draft_id thread_id subject body recipient_email cc bcc extra_recipients is_html timezone include_signature") && args.include_signature === false ? scope("draft") : [];
    case "GMAIL_CREATE_FILTER": {
      const action = args.action as { addLabelIds?: string[] } | undefined;
      return only("user_id criteria action") && action && Object.keys(action).length === 1 &&
        action.addLabelIds?.length === 1 && action.addLabelIds[0] === "STARRED" ? scope("labelFilter") : [];
    }
    case "GMAIL_BATCH_MODIFY_MESSAGES": {
      const allowed = only("userId user_id ids messageIds message_ids addLabelIds add_label_ids removeLabelIds remove_label_ids");
      if (!allowed) return [];
      return kind === "delete" ? scope("deleteMail") : undefined;
    }
    case "GMAIL_ADD_LABEL_TO_EMAIL": {
      const allowed = only("user_id userId message_id messageId add_label_ids addLabelIds remove_label_ids removeLabelIds label_ids");
      if (!allowed) return [];
      return kind === "delete" ? scope("deleteMail") : undefined;
    }
    case "GMAIL_MODIFY_THREAD_LABELS": {
      const allowed = only("user_id userId thread_id threadId add_label_ids addLabelIds remove_label_ids removeLabelIds");
      if (!allowed) return [];
      return kind === "delete" ? scope("deleteMail") : undefined;
    }
    case "GMAIL_CREATE_LABEL":
      return only("user_id userId label_name name label_list_visibility labelListVisibility message_list_visibility messageListVisibility background_color backgroundColor text_color textColor") ? undefined : [];
    case "OUTLOOK_PERMANENT_DELETE_MESSAGE":
    case "GMAIL_DELETE_MESSAGE":
    case "GMAIL_DELETE_THREAD":
    case "GMAIL_DELETE_DRAFT":
    case "GMAIL_MOVE_TO_TRASH":
    case "GMAIL_BATCH_DELETE_MESSAGES":
      return only("user_id userId message_id messageId id ids messageIds message_ids draft_id mail_folder_id") ? scope("deleteMail") : [];
    case "GOOGLEDRIVE_CREATE_PERMISSION":
      if (!only("file_id type role email_address send_notification_email expiration_time") || args.type !== "user" || !args.email_address) return [];
      return args.role === "reader" ? scope("shareRead", args.file_id) : args.role === "writer" ? scope("shareEdit", args.file_id) : [];
    case "ONE_DRIVE_CREATE_LINK": {
      if (!only("item_id user_id scope type expiration_date_time retain_inherited_permissions") || args.retain_inherited_permissions !== true ||
          (args.type !== "view" && args.type !== "edit")) return [];
      if (args.scope === "organization") return scope(args.type === "view" ? "orgViewLink" : "orgEditLink", args.item_id);
      if (args.scope === "anonymous") return scope(args.type === "view" ? "publicViewLink" : "publicEditLink", args.item_id);
      return [];
    }
    case "ONE_DRIVE_INVITE_USER_TO_ITEM": {
      if (!only("item_id recipients roles message send_invitation require_sign_in expiration_date_time user_id retain_inherited_permissions") || args.retain_inherited_permissions !== true || args.require_sign_in !== true ||
        !Array.isArray(args.recipients) || !args.recipients.length || !Array.isArray(args.roles) || args.roles.length !== 1) return [];
      return args.roles[0] === "read" ? scope("shareRead", args.item_id) : args.roles[0] === "write" ? scope("shareEdit", args.item_id) : [];
    }
    case "GOOGLEDOCS_UPDATE_EXISTING_DOCUMENT":
    case "GOOGLESLIDES_PRESENTATIONS_BATCH_UPDATE": {
      if (kind !== "delete") return;
      if (!documentBatchPolicy(slug, args)?.onlyRemovals) return [];
      return scope("removeContent", args.document_id ?? args.presentationId);
    }
    case "NOTION_UPDATE_PAGE":
    case "NOTION_UPDATE_ROW_DATABASE":
      if (kind === "delete") return only("page_id row_id archived delete_row") ? scope("archivePage", args.page_id ?? args.row_id) : [];
      if (Object.hasOwn(args, "archived") || Object.hasOwn(args, "delete_row")) {
        return only("page_id archived") && args.archived === false ? scope("restorePage", args.page_id) : [];
      }
      if (notionPropertyEffect(args.properties) !== "ordinary") return [];
      return only("page_id row_id properties icon cover") ? undefined : [];
    case "GOOGLECALENDAR_PATCH_EVENT":
      // Only the private-field patch accepted by unsupportedDelivery reaches this point.
      return;
    case "SLACK_SET_READ_CURSOR_IN_A_CONVERSATION":
      return only("ts channel") ? undefined : [];
    case "ONE_DRIVE_UPDATE_DRIVE_ITEM_METADATA":
      return only("item_id name description user_id drive_id group_id site_id if_match file_system_info") ? undefined : [];
    case "GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN":
      return only("title markdown_text image_assets") ? undefined : [];
    case "GOOGLESHEETS_CREATE_GOOGLE_SHEET1":
      return only("title") ? undefined : [];
    case "GOOGLESHEETS_VALUES_UPDATE":
      return only("range spreadsheet_id major_dimension value_input_option response_value_render_option response_datetime_render_option values auto_expand_sheet include_values_in_response") ? undefined : [];
    case "GOOGLESLIDES_CREATE_PRESENTATION":
      return only("title locale presentationId pageSize") ? undefined : [];
    default:
      return [];
  }
}

export interface BatchSensitiveCandidate {
  app?: AppId;
  unverified?: boolean;
  outbound?: boolean;
  alternateAccount: boolean;
  missing?: readonly SensitiveGrant[];
}

export interface OutboundTrustCandidate {
  app?: AppId;
  kind: ActionKind | null;
  unverified?: boolean;
  lasting: boolean;
  alternateAccount: boolean;
  sensitive?: { allowed: boolean; missing: readonly SensitiveGrant[] };
}

/**
 * True when an outbound verified call represents either a read or a grantable app action
 * (already allowed or eligible for a standing/sensitive grant once disclosure is trusted).
 * Prevents the Ask-first + disclosure-Ask catch-22 while keeping ungrantable actions one-time.
 */
export function isGrantableOutboundCall(c: OutboundTrustCandidate): boolean {
  if (c.unverified) return false;
  if (c.kind === null) return true;
  if (!c.app || c.alternateAccount) return false;
  if (c.sensitive) return c.sensitive.allowed || c.sensitive.missing.length > 0;
  return !c.lasting;
}

export interface OutboundTrustCall {
  app?: AppId;
  other?: string;
  appName: string;
  kind: ActionKind | null;
  unverified?: boolean;
  outbound?: boolean;
  lasting: boolean;
  alternateAccount: boolean;
  sensitive?: { allowed: boolean; missing: readonly SensitiveGrant[] };
}

/**
 * Resolves a single-service disclosure trust target for an outbound Composio batch or single call.
 * Built-in apps require verified grantable calls (`isGrantableOutboundCall`), while Composio Other
 * apps always offer `{ kind: "other-app" }` disclosure trust when their `disclosurePolicy` is still
 * `"ask"` (mirroring Custom MCP servers — trusting disclosure never grants standing write access).
 */
export function resolveOutboundDisclosureTrust(
  calls: readonly OutboundTrustCall[],
  opts: { appUntrusted: boolean; otherUntrusted: boolean; allowSingleReadUnverified?: boolean },
): DisclosureTrustTarget | undefined {
  const first = calls[0];
  if (!first) return undefined;
  if (first.app) {
    if (!opts.appUntrusted || !calls.every((c) => c.app === first.app)) return undefined;
    if (!calls.every((c) => isGrantableOutboundCall(c))) return undefined;
    return { kind: "connection", app: first.app, label: first.appName };
  }
  if (first.other) {
    if (!opts.otherUntrusted || !calls.every((c) => c.other === first.other)) return undefined;
    if (calls.length === 1 && !first.outbound && first.unverified && !opts.allowSingleReadUnverified) return undefined;
    return { kind: "other-app", id: first.other, label: first.appName };
  }
  return undefined;
}

/** Collects deduplicated sensitive grants when every asking step targets one verified app & account. */
export function collectBatchSensitiveGrants(
  app: AppId | undefined,
  candidates: readonly BatchSensitiveCandidate[],
): (SensitiveGrant & { app: AppId })[] | undefined {
  if (!app || !candidates.length) return undefined;
  if (!candidates.every(c => c.app === app && !c.unverified && !c.outbound && !c.alternateAccount && Boolean(c.missing?.length))) {
    return undefined;
  }
  const collected: (SensitiveGrant & { app: AppId })[] = [];
  let accountId: string | undefined;
  for (const c of candidates) {
    for (const g of c.missing ?? []) {
      if (accountId === undefined) accountId = g.accountId;
      else if (accountId !== g.accountId) return undefined;
      if (!collected.some(existing => sameStandingGrant(existing, g))) {
        collected.push({ ...g, app });
        if (collected.length > 10) return undefined;
      }
    }
  }
  return collected.length ? collected : undefined;
}
