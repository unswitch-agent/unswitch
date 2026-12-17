// Composio toolkit input contracts. Historical fields and tool aliases remain explicit.
// A new field or a different input shape requires individual review until its effect is verified.
import { matchesType, type Shapes } from "./field-shapes.ts";

type FieldType = "strings" | "string" | "boolean" | "integer" | "array" | "object";
export const hostedParameterContracts: Record<string, Partial<Record<FieldType, string>>> = {
  // Composio toolkits googlemeet 20261125_00, microsoft_teams 20261211_00 and zoom 20261210_00.
  // Only the fields below carry a verified effect. Expanded permissions and settings require separate review.
  GOOGLEMEET_GET_MEET: { string: "space_name" },
  GOOGLEMEET_LIST_CONFERENCE_RECORDS: { string: "filter page_token", integer: "page_size" },
  GOOGLEMEET_GET_CONFERENCE_RECORD_BY_NAME: { string: "name" },
  GOOGLEMEET_LIST_PARTICIPANTS: { string: "parent filter page_token", integer: "page_size" },
  GOOGLEMEET_LIST_RECORDINGS: { string: "parent page_token", integer: "page_size" },
  GOOGLEMEET_GET_TRANSCRIPTS_BY_CONFERENCE_RECORD_ID: { string: "conference_record_id page_token", integer: "page_size" },
  GOOGLEMEET_LIST_TRANSCRIPT_ENTRIES: { string: "conference_record_id transcript_id page_token", integer: "page_size" },
  GOOGLEMEET_CREATE_MEET: { object: "config" },
  MICROSOFT_TEAMS_SEARCH_MESSAGES: { string: "query region", integer: "size from_index", boolean: "enable_top_results" },
  MICROSOFT_TEAMS_CHATS_GET_ALL_CHATS: { string: "user_id filter page_token", integer: "top limit", strings: "select" },
  MICROSOFT_TEAMS_LIST_USER_CHAT_MESSAGES: { string: "user_id chat_id filter orderby page_token", integer: "top limit" },
  MICROSOFT_TEAMS_GET_CHAT_MESSAGE: { string: "chat_id message_id" },
  MICROSOFT_TEAMS_LIST_USER_JOINED_TEAMS: { string: "user_id page_token" },
  MICROSOFT_TEAMS_TEAMS_LIST_CHANNELS: { string: "team_id filter select page_token", boolean: "include_shared_channels" },
  MICROSOFT_TEAMS_TEAMS_LIST_CHANNEL_MESSAGES: { string: "team_id channel_id expand page_token", integer: "top" },
  MICROSOFT_TEAMS_GET_CHANNEL_MESSAGE: { string: "team_id channel_id message_id" },
  MICROSOFT_TEAMS_LIST_MESSAGE_REPLIES: { string: "team_id channel_id message_id expand filter search select orderby page_token", integer: "top skip", boolean: "count" },
  MICROSOFT_TEAMS_GET_ONLINE_MEETING: { string: "user_id meeting_id", strings: "expand select" },
  MICROSOFT_TEAMS_LIST_ONLINE_MEETINGS: { string: "user_id filter expand search select orderby page_token", integer: "top skip", boolean: "count" },
  MICROSOFT_TEAMS_TEAMS_POST_CHAT_MESSAGE: { string: "chat_id content content_type subject locale importance" },
  MICROSOFT_TEAMS_TEAMS_POST_CHANNEL_MESSAGE: { string: "team_id channel_id content content_type subject summary locale importance" },
  MICROSOFT_TEAMS_POST_MESSAGE_REPLY: { string: "team_id channel_id message_id content content_type subject summary locale importance" },
  MICROSOFT_TEAMS_CREATE_MEETING: { string: "user_id subject start_date_time end_date_time", boolean: "record_automatically" },
  ZOOM_LIST_MEETINGS: { string: "user_id from to type timezone next_page_token", integer: "page_size page_number" },
  ZOOM_GET_A_MEETING: { string: "meeting_id occurrence_id", boolean: "show_previous_occurrences" },
  ZOOM_GET_PAST_MEETING_PARTICIPANTS: { string: "meeting_id next_page_token", integer: "page_size" },
  ZOOM_LIST_ALL_RECORDINGS: { string: "user_id from to mc trash_type next_page_token", integer: "page_size meeting_id", boolean: "trash" },
  ZOOM_CREATE_A_MEETING: { string: "user_id topic agenda start_time timezone settings__auto__recording", integer: "type duration",
    boolean: "settings__waiting__room settings__join__before__host settings__use__pmi" },
  GMAIL_FETCH_EMAILS: { string: "query user_id page_token q", boolean: "verbose ids_only include_payload include_spam_trash", strings: "label_ids", integer: "max_results" },
  GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID: { string: "format user_id message_id" },
  GMAIL_GET_ATTACHMENT: { string: "user_id file_name message_id attachment_id" },
  GMAIL_FETCH_MESSAGE_BY_THREAD_ID: { string: "format user_id thread_id page_token" },
  GMAIL_LIST_THREADS: { string: "query user_id page_token", boolean: "verbose", integer: "max_results" },
  GMAIL_GET_DRAFT: { string: "format user_id draft_id" },
  GMAIL_LIST_DRAFTS: { string: "user_id page_token", boolean: "verbose", integer: "max_results" },
  GMAIL_LIST_LABELS: { string: "user_id", boolean: "include_details" },
  GMAIL_GET_LABEL: { string: "id user_id" },
  GMAIL_LIST_MESSAGES: { string: "q user_id page_token", strings: "label_ids", integer: "max_results", boolean: "include_spam_trash" },
  GMAIL_LIST_FILTERS: { string: "user_id" },
  GMAIL_GET_FILTER: { string: "id user_id" },
  GMAIL_LIST_SEND_AS: { string: "user_id" },
  GMAIL_GET_PROFILE: { string: "user_id" },
  GMAIL_GET_CONTACTS: { string: "page_token person_fields resource_name", boolean: "include_other_contacts" },
  OUTLOOK_LIST_OUTLOOK_ATTACHMENTS: { string: "user_id message_id response_detail", integer: "top" },
  OUTLOOK_LIST_MESSAGES: { integer: "top skip", string: "filter folder search subject user_id importance page_token from_address conversation_id response_detail subject_contains subject_endswith sent_date_time_gt sent_date_time_lt subject_startswith received_date_time_ge received_date_time_gt received_date_time_le received_date_time_lt", strings: "select orderby categories", boolean: "is_read has_attachments include_sensitivity_label" },
  OUTLOOK_GET_MESSAGE: { strings: "select", string: "user_id message_id", boolean: "include_sensitivity_label" },
  OUTLOOK_SEARCH_MESSAGES: { integer: "size from_index", string: "query region subject user_id fromEmail page_token", boolean: "hasAttachments enable_top_results include_sensitivity_label" },
  OUTLOOK_SEARCH_EVENTS: { integer: "size from_index", string: "query page_token end_datetime start_datetime user_id", boolean: "include_sensitivity_label" },
  OUTLOOK_LIST_EVENTS: { integer: "top skip", string: "filter user_id timezone page_token calendar_id", strings: "select orderby", boolean: "expand_recurring_events include_sensitivity_label" },
  OUTLOOK_LIST_CALENDARS: { integer: "top skip", string: "filter user_id page_token", strings: "select orderby" },
  OUTLOOK_LIST_MAIL_FOLDERS: { integer: "top skip", boolean: "count include_hidden_folders", string: "filter select orderby user_id page_token" },
  OUTLOOK_LIST_MAIL_FOLDER_MESSAGES: { integer: "top skip", strings: "expand select", string: "filter orderby user_id page_token mail_folder_id", boolean: "include_sensitivity_label" },
  OUTLOOK_GET_USER_CALENDAR_EVENT: { string: "user_id event_id", boolean: "include_sensitivity_label" },
  OUTLOOK_GET_SCHEDULE: { string: "userId availabilityViewInterval", object: "endTime startTime", strings: "schedules" },
  SLACK_FETCH_CONVERSATION_HISTORY: { boolean: "include_locale inclusive include_all_metadata", string: "view cursor latest oldest channel", integer: "limit" },
  SLACK_LIST_CONVERSATIONS: { string: "user types cursor team_id", integer: "limit", boolean: "exclude_archived" },
  SLACK_SEARCH_MESSAGES: { integer: "page count", string: "sort query cursor team_id sort_dir", boolean: "highlight auto_paginate" },
  SLACK_LIST_UNREAD_CHANNEL_MESSAGES: { integer: "limit", string: "cursor channel", boolean: "include_all_metadata" },
  SLACK_LIST_ALL_CHANNELS: { integer: "limit", string: "types cursor team_id", boolean: "exclude_archived" },
  NOTION_QUERY_DATABASE: { array: "sorts", integer: "page_size", string: "database_id start_cursor" },
  NOTION_FETCH_BLOCK_CONTENTS: { string: "block_id start_cursor", integer: "page_size" },
  NOTION_SEARCH_NOTION_PAGE: { string: "query direction timestamp filter_value start_cursor filter_property", integer: "page_size", strings: "filter_properties" },
  NOTION_RETRIEVE_PAGE: { string: "page_id" },
  NOTION_GET_PAGE_MARKDOWN: { string: "page_id", boolean: "include_transcript" },
  NOTION_FETCH_DATABASE: { string: "database_id" },
  NOTION_QUERY_DATA_SOURCE: { array: "sorts", strings: "filter_properties", object: "filter", integer: "page_size", string: "start_cursor data_source_id" },
  GOOGLECALENDAR_EVENTS_LIST: { string: "query fields iCalUID orderBy timeMax timeMin timeZone pageToken syncToken calendarId updatedMin sharedExtendedProperty privateExtendedProperty calendar_id order_by time_min time_max page_token", strings: "eventTypes", integer: "maxResults maxAttendees max_results", boolean: "showDeleted singleEvents alwaysIncludeEmail showHiddenInvitations single_events" },
  GOOGLECALENDAR_LIST_CALENDARS: { string: "page_token sync_token min_access_role", integer: "max_results", boolean: "show_hidden show_deleted" },
  GOOGLECALENDAR_FREE_BUSY_QUERY: { array: "items", string: "timeMax timeMin timeZone", integer: "groupExpansionMax calendarExpansionMax" },
  GOOGLECALENDAR_EVENTS_GET: { string: "event_id time_zone calendar_id", integer: "max_attendees" },
  GOOGLECALENDAR_EVENTS_INSTANCES: { string: "eventId timeMax timeMin timeZone pageToken calendarId originalStart", integer: "maxResults maxAttendees", boolean: "showDeleted" },
  GOOGLECALENDAR_FIND_EVENT: { string: "query order_by time_max time_min page_token calendar_id updated_min", strings: "event_types", integer: "max_results", boolean: "show_deleted single_events" },
  GOOGLECALENDAR_FIND_FREE_SLOTS: { array: "items", string: "time_max time_min timezone", integer: "group_expansion_max calendar_expansion_max" },
  GOOGLECALENDAR_LIST_CALENDAR_RESOURCES: { string: "query orderBy customer pageToken", integer: "maxResults" },
  GOOGLECALENDAR_EVENTS_LIST_ALL_CALENDARS: { string: "q time_max time_min response_detail", strings: "event_types calendar_ids", boolean: "show_deleted single_events", integer: "max_results_per_calendar" },
  GOOGLEDOCS_GET_DOCUMENT_BY_ID: { string: "id document_id", boolean: "includeTabsContent include_tabs_content" },
  GOOGLEDOCS_GET_DOCUMENT_PLAINTEXT: { strings: "tab_ids", string: "document_id table_row_delimiter table_cell_delimiter", boolean: "include_tables include_footers include_headers include_footnotes include_tabs_content" },
  GOOGLEDOCS_SEARCH_DOCUMENTS: { string: "query order_by page_token created_after modified_after response_detail", integer: "max_results", boolean: "starred_only shared_with_me include_trashed include_shared_drives" },
  GOOGLESHEETS_GET_SHEET_NAMES: { boolean: "exclude_hidden", string: "spreadsheet_id" },
  GOOGLESHEETS_GET_BATCH_VALUES: { strings: "ranges", string: "spreadsheet_id major_dimension value_render_option date_time_render_option" },
  GOOGLESHEETS_GET_SPREADSHEET_INFO: { string: "fields spreadsheet_id", strings: "ranges", boolean: "include_grid_data exclude_tables_in_banded_ranges" },
  GOOGLESHEETS_LOOKUP_SPREADSHEET_ROW: { string: "query range spreadsheet_id value_render_option date_time_render_option", boolean: "case_sensitive normalize_whitespace" },
  GOOGLESLIDES_PRESENTATIONS_GET: { string: "fields presentationId presentationName presentation_id" },
  GOOGLESLIDES_PRESENTATIONS_PAGES_GET: { string: "pageObjectId presentationId" },
  GOOGLESLIDES_PRESENTATIONS_PAGES_GET_THUMBNAIL: { string: "pageObjectId presentationId thumbnailProperties.mimeType thumbnailProperties.thumbnailSize" },
  GOOGLEDRIVE_FIND_FILE: { string: "q fields spaces corpora driveId orderBy folder_id pageToken include_labels original_email_query original_bare_text_query original_invalid_pagetoken include_permissions_for_view page_token", integer: "pageSize page_size", boolean: "pagetoken_dropped supportsAllDrives editors_field_removed email_query_transformed orderby_size_transformed includeItemsFromAllDrives emailaddress_field_removed bare_text_query_transformed" },
  GOOGLEDRIVE_LIST_FILES: { string: "q fields spaces corpora driveId orderBy folderId pageToken includeLabels includePermissionsForView", integer: "pageSize", boolean: "supportsAllDrives includeItemsFromAllDrives" },
  GOOGLEDRIVE_FIND_FOLDER: { boolean: "starred", integer: "page_size", string: "name_exact page_token name_contains modified_after parent_folder_id name_not_contains full_text_contains full_text_not_contains" },
  GOOGLEDRIVE_GET_FILE_METADATA: { string: "fields fileId includeLabels includePermissionsForView", boolean: "supportsAllDrives" },
  GOOGLEDRIVE_DOWNLOAD_FILE: { string: "fileId mime_type" },
  ONE_DRIVE_ONEDRIVE_LIST_ITEMS: { integer: "top", strings: "select", string: "user_id page_token folder_id item_id" },
  ONE_DRIVE_ONEDRIVE_FIND_FILE: { string: "name cursor folder user_id response_detail", integer: "limit" },
  ONE_DRIVE_GET_ITEM: { string: "item_id drive_id", strings: "select_fields expand_relations" },
  ONE_DRIVE_LIST_FOLDER_CHILDREN: { integer: "top", strings: "expand select", string: "orderby site_id drive_id page_token folder_path folder_item_id", boolean: "use_me_drive" },
  ONE_DRIVE_GET_ROOT: { string: "user_id", strings: "select_fields" },
  GMAIL_SEND_EMAIL: { strings: "cc bcc extra_recipients", string: "body subject user_id attachment from_email recipient_email", boolean: "is_html include_signature" },
  GMAIL_CREATE_EMAIL_DRAFT: { strings: "cc bcc extra_recipients", string: "body subject user_id timezone thread_id attachment recipient_email", boolean: "is_html include_signature" },
  GMAIL_UPDATE_DRAFT: { strings: "cc bcc extra_recipients", string: "body subject user_id draft_id thread_id attachment recipient_email", boolean: "is_html include_signature" },
  GMAIL_CREATE_FILTER: { object: "action criteria", string: "user_id" },
  GMAIL_BATCH_MODIFY_MESSAGES: { string: "userId user_id", strings: "ids messageIds message_ids addLabelIds add_label_ids removeLabelIds remove_label_ids" },
  GMAIL_ADD_LABEL_TO_EMAIL: { string: "user_id userId message_id messageId", strings: "add_label_ids addLabelIds remove_label_ids removeLabelIds label_ids" },
  GMAIL_MODIFY_THREAD_LABELS: { string: "user_id userId thread_id threadId", strings: "add_label_ids addLabelIds remove_label_ids removeLabelIds" },
  GMAIL_CREATE_LABEL: { string: "user_id userId label_name name label_list_visibility labelListVisibility message_list_visibility messageListVisibility background_color backgroundColor text_color textColor" },
  GMAIL_DELETE_MESSAGE: { string: "user_id message_id" },
  GMAIL_DELETE_THREAD: { string: "id user_id" },
  GMAIL_DELETE_DRAFT: { string: "user_id draft_id" },
  GMAIL_MOVE_TO_TRASH: { string: "user_id userId message_id messageId" },
  GMAIL_BATCH_DELETE_MESSAGES: { string: "user_id userId", strings: "ids messageIds message_ids" },
  SLACK_SEND_MESSAGE: { array: "blocks", string: "channel thread_ts fallback_text markdown_text text", boolean: "unfurl_links unfurl_media reply_broadcast" },
  SLACK_SCHEDULE_MESSAGE: { string: "text parse blocks channel post_at thread_ts attachments markdown_text", boolean: "link_names unfurl_links unfurl_media reply_broadcast" },
  SLACK_SET_READ_CURSOR_IN_A_CONVERSATION: { string: "ts channel" },
  OUTLOOK_SEND_EMAIL: { string: "to body subject to_name user_id attachment from_address", boolean: "is_html save_to_sent_items", strings: "cc_emails bcc_emails" },
  OUTLOOK_UPDATE_EMAIL: { object: "From body flag sender", boolean: "is_read is_read_receipt_requested is_delivery_receipt_requested", string: "subject user_id importance message_id internet_message_id inference_classification", array: "reply_to cc_recipients to_recipients bcc_recipients", strings: "categories" },
  OUTLOOK_MOVE_MESSAGE: { string: "user_id message_id destination_id" },
  OUTLOOK_CREATE_DRAFT: { string: "body subject user_id attachment", boolean: "is_html", array: "cc_recipients to_recipients bcc_recipients" },
  OUTLOOK_PERMANENT_DELETE_MESSAGE: { string: "user_id message_id mail_folder_id" },
  GOOGLEDRIVE_CREATE_PERMISSION: { string: "role type domain file_id email_address email_message expiration_time", boolean: "transfer_ownership supports_all_drives allow_file_discovery move_to_new_owners_root send_notification_email use_domain_admin_access" },
  GOOGLEDRIVE_UPLOAD_FILE: { object: "file_to_upload", string: "folder_to_upload_to" },
  NOTION_UPDATE_PAGE: { object: "icon cover properties", string: "page_id", boolean: "archived" },
  NOTION_UPDATE_ROW_DATABASE: { string: "icon cover row_id", boolean: "delete_row", array: "properties" },
  ONE_DRIVE_INVITE_USER_TO_ITEM: { array: "recipients", strings: "roles", string: "item_id message site_id user_id drive_id group_id password expiration_date_time", boolean: "require_sign_in send_invitation retain_inherited_permissions" },
  ONE_DRIVE_CREATE_LINK: { string: "type scope item_id site_id user_id drive_id group_id password expiration_date_time", array: "recipients", boolean: "retain_inherited_permissions" },
  ONE_DRIVE_ONEDRIVE_UPLOAD_FILE: { object: "file source_headers file_system_info", string: "folder site_id user_id drive_id file_name source_url description if_match_etag conflict_behavior", boolean: "verify_ssl defer_commit" },
  ONE_DRIVE_UPDATE_DRIVE_ITEM_METADATA: { string: "name description item_id site_id user_id drive_id group_id if_match parent_reference_id parent_reference_drive_id", object: "file_system_info" },
  ONE_DRIVE_MOVE_ITEM: { string: "name itemId siteId userId driveId groupId description", object: "parentReference" },
  GOOGLECALENDAR_CREATE_EVENT: { string: "summary end_date location timezone eventType start_date visibility calendar_id description end_datetime send_updates transparency start_datetime", array: "attendees", strings: "recurrence", boolean: "guestsCanModify exclude_organizer create_meeting_room guestsCanInviteOthers guestsCanSeeOtherGuests", object: "birthdayProperties extended_properties focusTimeProperties outOfOfficeProperties workingLocationProperties", integer: "event_duration_hour event_duration_minutes" },
  GOOGLECALENDAR_PATCH_EVENT: { object: "source reminders conference_data extended_properties focus_time_properties out_of_office_properties working_location_properties", string: "status summary color_id end_time event_id location timezone start_time visibility calendar_id description send_updates transparency rsvp_response", integer: "sequence max_attendees conference_data_version", array: "attendees attachments", strings: "recurrence", boolean: "attendees_omitted guests_can_modify anyone_can_add_self supports_attachments guests_can_invite_others guests_can_see_other_guests" },
  GOOGLEDOCS_UPDATE_EXISTING_DOCUMENT: { array: "edit_docs", string: "document_id" },
  GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN: { string: "title markdown_text", array: "image_assets" },
  GOOGLESHEETS_VALUES_UPDATE: { string: "range spreadsheet_id major_dimension value_input_option response_value_render_option response_datetime_render_option", array: "values", boolean: "auto_expand_sheet include_values_in_response" },
  GOOGLESHEETS_CREATE_GOOGLE_SHEET1: { string: "title folder_id folder_name" },
  GOOGLESLIDES_PRESENTATIONS_BATCH_UPDATE: { array: "requests", object: "writeControl", string: "markdown_text presentationId" },
  GOOGLESLIDES_CREATE_PRESENTATION: { string: "title locale presentationId", object: "pageSize" },
};
if (hostedParameterContracts.SLACK_SEND_MESSAGE) {
  hostedParameterContracts.SLACK_POST_MESSAGE = hostedParameterContracts.SLACK_SEND_MESSAGE;
}
if (hostedParameterContracts.OUTLOOK_LIST_MESSAGES) {
  hostedParameterContracts.OUTLOOK_OUTLOOK_LIST_MESSAGES = hostedParameterContracts.OUTLOOK_LIST_MESSAGES;
}
if (hostedParameterContracts.SLACK_LIST_ALL_CHANNELS) {
  hostedParameterContracts.SLACK_LIST_ALL_SLACK_TEAM_CHANNELS_WITH_VARIOUS_FILTERS = hostedParameterContracts.SLACK_LIST_ALL_CHANNELS;
}
if (hostedParameterContracts.OUTLOOK_UPDATE_EMAIL) {
  hostedParameterContracts.OUTLOOK_UPDATE_DRAFT = hostedParameterContracts.OUTLOOK_UPDATE_EMAIL;
}

// Compound inputs need a verified inner shape to use automatic access. Unlisted forms
// keep the existing one-time review or read-only refusal. No new object field opts in by default.
const ordinaryNotionValues = {
  title: "RichText[]", rich_text: "RichText[]", number: "number", checkbox: "boolean", url: "string", email: "string", phone_number: "string",
};

export function notionPropertyEffect(properties: unknown) {
  if (Array.isArray(properties)) {
    if (properties.some(row => row?.type === "relation")) return "relation";
    if (properties.some(row => ["select", "multi_select"].includes(row?.type))) return "options";
    if (properties.some(row => !Object.hasOwn(ordinaryNotionValues, row?.type) && row?.type !== "date")) return "unknown";
  } else if (properties && typeof properties === "object") {
    const values = Object.values(properties);
    if (values.some(p => p && typeof p === "object" && Object.hasOwn(p, "relation"))) return "relation";
    const named = (v: unknown) => v && typeof v === "object" && Object.hasOwn(v, "name");
    if (values.some(p => named(p?.select) || Array.isArray(p?.multi_select) && p.multi_select.some(named))) return "options";
  }
  return "ordinary";
}

const shapes: Shapes = {
  MeetConfig: { accessType: "string", entryPointAccess: "string" },
  NotionFilter: { property: "string", timestamp: "string", and: "NotionFilter[]", or: "NotionFilter[]",
    checkbox: "Checkbox", date: "DateFilter", created_time: "DateFilter", last_edited_time: "DateFilter",
    number: "NumberFilter", unique_id: "NumberFilter", title: "TextFilter", rich_text: "TextFilter",
    url: "TextFilter", email: "TextFilter", phone_number: "TextFilter", select: "ChoiceFilter", status: "ChoiceFilter",
    multi_select: "ContainsFilter", people: "ContainsFilter", relation: "ContainsFilter", files: "EmptyFilter",
    formula: "FormulaFilter", rollup: "RollupFilter" },
  Checkbox: { equals: "boolean", does_not_equal: "boolean" },
  EmptyFilter: { is_empty: "boolean", is_not_empty: "boolean" },
  ChoiceFilter: { equals: "string", does_not_equal: "string", is_empty: "boolean", is_not_empty: "boolean" },
  ContainsFilter: { contains: "string", does_not_contain: "string", is_empty: "boolean", is_not_empty: "boolean" },
  TextFilter: { equals: "string", does_not_equal: "string", contains: "string", does_not_contain: "string",
    starts_with: "string", ends_with: "string", is_empty: "boolean", is_not_empty: "boolean" },
  NumberFilter: { equals: "number", does_not_equal: "number", greater_than: "number", greater_than_or_equal_to: "number",
    less_than: "number", less_than_or_equal_to: "number", is_empty: "boolean", is_not_empty: "boolean" },
  DateFilter: { equals: "string", before: "string", after: "string", on_or_before: "string", on_or_after: "string",
    is_empty: "boolean", is_not_empty: "boolean", past_week: "Empty", past_month: "Empty", past_year: "Empty",
    next_week: "Empty", next_month: "Empty", next_year: "Empty", this_week: "Empty" },
  Empty: {}, FormulaFilter: { checkbox: "Checkbox", date: "DateFilter", number: "NumberFilter", string: "TextFilter" },
  RollupFilter: { any: "NotionFilter", every: "NotionFilter", none: "NotionFilter", number: "NumberFilter", date: "DateFilter" },
  Time: { dateTime: "string", timeZone: "string" },
  CalendarId: { id: "string" },
  Guest: { email: "string", displayName: "string", optional: "boolean", resource: "boolean", responseStatus: "string", comment: "string", additionalGuests: "integer" },
  Status: { autoDeclineMode: "string", declineMessage: "string", chatStatus: "string" },
  Reminder: { method: "string", minutes: "integer" },
  Reminders: { useDefault: "boolean", overrides: "Reminder[]" },
  Extended: { private: "map:string", shared: "map:string" },
  FilterAction: { addLabelIds: "string[]", removeLabelIds: "string[]", forward: "string" },
  FilterCriteria: { from: "string", to: "string", subject: "string", query: "string", negatedQuery: "string",
    hasAttachment: "boolean", excludeChats: "boolean", size: "integer", sizeComparison: "string" },
  DriveParent: { id: "string", driveId: "string", path: "string" },
  DriveRecipient: { email: "string", objectId: "string", alias: "string" },
  Body: { content: "string", contentType: "string" },
  Email: { address: "string", name: "string" },
  Recipient: { emailAddress: "Email" },
  DatabaseSort: { property_name: "string", ascending: "boolean" },
  DataSourceSort: { property: "string", timestamp: "string", direction: "string" },
  RichText: { type: "string", text: "Text" }, Text: { content: "string" },
  Id: { id: "string" },
  NotionProperty: { ...ordinaryNotionValues, select: "Id", multi_select: "Id[]" },
  RowProperty: { name: "string", type: "string", value: "string|number|boolean" },
  WriteControl: { requiredRevisionId: "string" },
};
const compound: Shapes = {
  GOOGLEMEET_CREATE_MEET: { config: "MeetConfig" },
  OUTLOOK_GET_SCHEDULE: { startTime: "Time", endTime: "Time" },
  GOOGLECALENDAR_FREE_BUSY_QUERY: { items: "(string|CalendarId)[]" }, GOOGLECALENDAR_FIND_FREE_SLOTS: { items: "(string|CalendarId)[]" },
  GOOGLECALENDAR_CREATE_EVENT: { attendees: "(string|Guest)[]", extended_properties: "Extended",
    focusTimeProperties: "Status", outOfOfficeProperties: "Status" },
  GOOGLECALENDAR_PATCH_EVENT: { reminders: "Reminders", extended_properties: "Extended" },
  GMAIL_CREATE_FILTER: { action: "FilterAction", criteria: "FilterCriteria" },
  NOTION_QUERY_DATABASE: { sorts: "DatabaseSort[]" }, NOTION_QUERY_DATA_SOURCE: { sorts: "DataSourceSort[]", filter: "NotionFilter" },
  NOTION_UPDATE_PAGE: { properties: "map:NotionProperty" }, NOTION_UPDATE_ROW_DATABASE: { properties: "RowProperty[]" },
  ONE_DRIVE_MOVE_ITEM: { parentReference: "DriveParent" },
  ONE_DRIVE_CREATE_LINK: { recipients: "(string|DriveRecipient)[]" }, ONE_DRIVE_INVITE_USER_TO_ITEM: { recipients: "(string|DriveRecipient)[]" },
  GOOGLESLIDES_PRESENTATIONS_BATCH_UPDATE: { writeControl: "WriteControl" },
  GOOGLESHEETS_VALUES_UPDATE: { values: "(string|boolean|number|null)[][]" },
  OUTLOOK_UPDATE_EMAIL: { body: "Body", From: "Recipient", sender: "Recipient", reply_to: "(string|Recipient)[]",
    to_recipients: "(string|Recipient)[]", cc_recipients: "(string|Recipient)[]", bcc_recipients: "(string|Recipient)[]" },
  OUTLOOK_CREATE_DRAFT: { to_recipients: "(string|Recipient)[]", cc_recipients: "(string|Recipient)[]", bcc_recipients: "(string|Recipient)[]" },
};

const parameters = new Map(Object.entries(hostedParameterContracts).map(([slug, groups]) => {
  const fields = new Map<string, string>();
  for (const [type, names] of Object.entries(groups)) for (const name of names.split(" ")) fields.set(name, type);
  return [slug, fields] as const;
}));

const NULLABLE_LABEL_ARRAY_SLUGS = new Set([
  "GMAIL_BATCH_MODIFY_MESSAGES",
  "GMAIL_ADD_LABEL_TO_EMAIL",
  "GMAIL_MODIFY_THREAD_LABELS",
]);
const NULLABLE_LABEL_ARRAY_FIELDS = new Set([
  "addLabelIds",
  "add_label_ids",
  "removeLabelIds",
  "remove_label_ids",
  "label_ids",
]);

function isAllowedNullOptionalField(slug: string, name: string, value: unknown): boolean {
  return value === null && NULLABLE_LABEL_ARRAY_SLUGS.has(slug) && NULLABLE_LABEL_ARRAY_FIELDS.has(name);
}

export function parameterCoverage(slug: string, args: Record<string, unknown>): "verified" | "unknown-field" | "unknown-content" {
  const fields = parameters.get(slug);
  if (!fields) return "unknown-field";
  let verified = true;
  for (const [name, value] of Object.entries(args)) {
    if (isAllowedNullOptionalField(slug, name, value)) continue;
    const type = fields.get(name);
    if (type === "array" || type === "object" || type === "strings") {
      if (type === "object" ? !value || typeof value !== "object" || Array.isArray(value) : !Array.isArray(value)) return "unknown-field";
      if (type === "strings") {
        if (!(value as unknown[]).every(v => typeof v === "string")) verified = false;
        continue;
      }
      if ((slug === "GOOGLEDOCS_UPDATE_EXISTING_DOCUMENT" && name === "edit_docs") ||
          (slug === "GOOGLESLIDES_PRESENTATIONS_BATCH_UPDATE" && name === "requests")) continue; // Checked by documentBatchPolicy.
      const shape = compound[slug === "OUTLOOK_UPDATE_DRAFT" ? "OUTLOOK_UPDATE_EMAIL" : slug]?.[name];
      if (typeof shape !== "string" || !matchesType(shapes, shape, value, 0)) verified = false;
    } else if (!type || (type === "integer" ? !Number.isSafeInteger(value) : typeof value !== type)) return "unknown-field";
  }
  return verified ? "verified" : "unknown-content";
}

export function invalidParameterFields(slug: string, args: Record<string, unknown>): string[] {
  const fields = parameters.get(slug);
  if (!fields) return [];
  const invalid: string[] = [];
  for (const [name, value] of Object.entries(args)) {
    if (isAllowedNullOptionalField(slug, name, value)) continue;
    const type = fields.get(name);
    const bad =
      !type ||
      (type === "object"
        ? !value || typeof value !== "object" || Array.isArray(value)
        : type === "array" || type === "strings"
          ? !Array.isArray(value)
          : type === "integer"
            ? !Number.isSafeInteger(value)
            : typeof value !== type);
    if (bad) {
      invalid.push(name.slice(0, 64));
      if (invalid.length >= 8) break;
    }
  }
  return invalid;
}
