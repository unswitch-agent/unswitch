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
  outlook: { send: ["OUTLOOK_SEND_EMAIL"], change: ["OUTLOOK_UPDATE_EMAIL", "OUTLOOK_MOVE_MESSAGE", "OUTLOOK_CREATE_DRAFT", "OUTLOOK_UPDATE_DRAFT"], delete: ["OUTLOOK_PERMANENT_DELETE_MESSAGE"] },
  "google-drive": { share: ["GOOGLEDRIVE_CREATE_PERMISSION"] },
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

function formatSheetRefusal(issue: SheetCellIssue, pt: boolean): string {
  const pos = pt ? `linha ${issue.row}, coluna ${issue.col}` : `row ${issue.row}, col ${issue.col}`;
  const named = issue.name ? ` (${issue.name})` : "";
  switch (issue.kind) {
    case "function":
      return pt
        ? `A célula em (${pos})${named} usa uma função não verificada em USER_ENTERED, então o provedor pode buscar conteúdo externo ou executar scripts personalizados depois da revisão. Tente novamente com value_input_option: "RAW" para texto literal, use uma fórmula local verificada ou conclua no aplicativo do provedor.`
        : `Cell at (${pos})${named} uses an unverified function under USER_ENTERED, so the provider could fetch external content or run custom scripts after review. Retry with value_input_option: "RAW" for literal text, replace it with a verified local formula, or finish in the provider app.`;
    case "dynamic-hyperlink":
      return pt
        ? `A célula em (${pos}) usa um link HYPERLINK dinâmico ou fora de HTTP(S) em USER_ENTERED, o que o provedor pode usar para buscar conteúdo externo ou abrir links inseguros depois da revisão. Tente novamente com value_input_option: "RAW" para texto literal, use HYPERLINK("https://...", "rótulo") estático ou conclua no aplicativo do provedor.`
        : `Cell at (${pos}) uses a dynamic or non-HTTP(S) HYPERLINK URL under USER_ENTERED, which the provider could use to fetch external content or run unsafe links after review. Retry with value_input_option: "RAW" for literal text, use a static HYPERLINK("https://...", "label"), or finish in the provider app.`;
    case "external-ref":
      return pt
        ? `A célula em (${pos}) faz referência a outra planilha ou URL em USER_ENTERED, então o provedor pode buscar conteúdo externo depois da revisão. Tente novamente com value_input_option: "RAW" para texto literal, use apenas referências desta planilha ou conclua no aplicativo do provedor.`
        : `Cell at (${pos}) references an external workbook or URL under USER_ENTERED, so the provider could fetch external content after review. Retry with value_input_option: "RAW" for literal text, use only references within this spreadsheet, or finish in the provider app.`;
    default:
      return pt
        ? `A célula em (${pos})${named} contém uma expressão de fórmula não verificada em USER_ENTERED em que o provedor pode buscar conteúdo externo depois da revisão. Tente novamente com value_input_option: "RAW" para texto literal, use referências de célula A1 explícitas com uma fórmula local verificada ou conclua no aplicativo do provedor.`
        : `Cell at (${pos})${named} contains an unverified formula expression under USER_ENTERED where the provider could fetch external content after review. Retry with value_input_option: "RAW" for literal text, use explicit A1 cell references with a verified local formula, or finish in the provider app.`;
  }
}

/** These provider-side fetches cannot enforce the local policy on subsequent redirects. */
function providerFetchRefusal(slug: string, args: Record<string, unknown>, pt: boolean): DeliveryRefusal | undefined {
  switch (slug) {
    case "GOOGLEDOCS_UPDATE_EXISTING_DOCUMENT":
    case "GOOGLESLIDES_PRESENTATIONS_BATCH_UPDATE": {
      if ((typeof args.markdown_text === "string" && /!\[|<img\b/i.test(args.markdown_text)) ||
          documentBatchPolicy(slug, args)?.remote === true) {
        return {
          reason: pt
            ? "URLs remotas de imagem ou mídia no Google Docs ou Google Slides não podem ser incluídas porque o provedor pode buscar conteúdo externo depois da revisão. Remova as imagens remotas ou adicione-as no aplicativo do provedor."
            : "Remote image or media URLs in Google Docs or Google Slides cannot be included because the provider could fetch external content after review. Remove the remote images, or add them in the provider app.",
        };
      }
      return undefined;
    }
    case "GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN":
      if ((args.image_assets !== undefined && (!Array.isArray(args.image_assets) || args.image_assets.length > 0)) ||
          (typeof args.markdown_text === "string" && /!\[|<img\b/i.test(args.markdown_text))) {
        return {
          reason: pt
            ? "URLs remotas de imagem ou mídia no Google Docs ou Google Slides não podem ser incluídas porque o provedor pode buscar conteúdo externo depois da revisão. Remova as imagens remotas ou adicione-as no aplicativo do provedor."
            : "Remote image or media URLs in Google Docs or Google Slides cannot be included because the provider could fetch external content after review. Remove the remote images, or add them in the provider app.",
        };
      }
      return undefined;
    case "GOOGLESHEETS_VALUES_UPDATE": {
      const issue = inspectSheetValues(args);
      return issue ? { reason: formatSheetRefusal(issue, pt), retryable: true } : undefined;
    }
    case "SLACK_SEND_MESSAGE":
    case "SLACK_POST_MESSAGE":
    case "SLACK_SCHEDULE_MESSAGE":
      if (typeof args.blocks === "string" || typeof args.attachments === "string") {
        return {
          retryable: true,
          reason: pt
            ? "O Slack não aceita blocks ou attachments em string porque o provedor pode buscar conteúdo externo em URLs incorporadas depois da revisão. Envie texto simples ou blocos estruturados sem URLs de imagem remotas e tente novamente, ou conclua no aplicativo do provedor."
            : "Slack cannot accept stringified blocks or attachments because the provider could fetch external content from embedded URLs after review. Pass plain text or structured blocks without remote image URLs and retry, or finish in the provider app.",
        };
      }
      if ([args.unfurl_links, args.unfurl_media].some(v => v !== undefined && v !== false)) {
        return {
          retryable: true,
          reason: pt
            ? "As pré-visualizações de links ou mídia do Slack estão ativadas, então o provedor pode buscar conteúdo externo depois da revisão. Tente novamente com unfurl_links: false e unfurl_media: false (ou omita esses campos), ou conclua no aplicativo do provedor."
            : "Slack link or media previews are enabled, so the provider could fetch external content after review. Retry with unfurl_links: false and unfurl_media: false (or omit them), or finish in the provider app.",
        };
      }
      if (/"(?:image_url|thumb_url|video_url|author_icon|footer_icon)"\s*:/.test(JSON.stringify([args.blocks, args.attachments]))) {
        return {
          retryable: true,
          reason: pt
            ? "Os blocos ou anexos do Slack incluem uma URL remota de imagem ou mídia, então o provedor pode buscar conteúdo externo depois da revisão. Remova a URL de mídia remota e tente novamente, ou conclua no aplicativo do provedor."
            : "Slack blocks or attachments include a remote image or media URL, so the provider could fetch external content after review. Remove the remote media URL and retry, or finish in the provider app.",
        };
      }
      return undefined;
    case "NOTION_UPDATE_ROW_DATABASE":
      if ((typeof args.cover === "string" && args.cover.trim()) ||
          (typeof args.icon === "string" && /:|\/\//.test(args.icon)) ||
          (Array.isArray(args.properties) && args.properties.some(p => p?.type === "files")) ||
          /"external"\s*:/.test(JSON.stringify(args.properties))) {
        return {
          reason: pt
            ? "URLs remotas de capa, ícone ou arquivo no Notion não podem ser salvas porque o provedor pode buscar conteúdo externo depois da revisão. Omita esses campos ou adicione-os no aplicativo do provedor."
            : "Remote cover, icon, or file URLs in Notion cannot be saved because the provider could fetch external content after review. Omit those fields, or add them in the provider app.",
        };
      }
      return undefined;
    case "NOTION_UPDATE_PAGE":
      if (/"external"\s*:/.test(JSON.stringify([args.icon, args.cover, args.properties]))) {
        return {
          reason: pt
            ? "URLs remotas de capa, ícone ou arquivo no Notion não podem ser salvas porque o provedor pode buscar conteúdo externo depois da revisão. Omita esses campos ou adicione-os no aplicativo do provedor."
            : "Remote cover, icon, or file URLs in Notion cannot be saved because the provider could fetch external content after review. Omit those fields, or add them in the provider app.",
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
  return locale === "pt-BR"
    ? [{ label: "Quem poderá ver", value: "Todas as pessoas com acesso à agenda, inclusive quem normalmente vê apenas os horários livres e ocupados, poderão ver os detalhes do evento." }]
    : [{ label: "Who can see this", value: "Everyone with access to this calendar can see the event details, including people who normally see only free or busy times." }];
}

export function unsupportedDeliveryDetail(slug: string, args: Record<string, unknown>, locale = "en"): DeliveryRefusal | undefined {
  const pt = locale === "pt-BR";
  if (slug === "GMAIL_GET_ATTACHMENT" || slug === "GOOGLEDRIVE_DOWNLOAD_FILE" ||
      /^OUTLOOK_(?:GET|LIST|DOWNLOAD)_.*ATTACHMENT/.test(slug) && slug !== "OUTLOOK_LIST_OUTLOOK_ATTACHMENTS") {
    const tool = slug.startsWith("GMAIL_") ? "gmail_read_attachments" : slug.startsWith("OUTLOOK_") ? "outlook_read_attachments" : "google_drive_read_files";
    return { reason: pt ? `Use ${tool} com os arquivos listados pela conta. Não use links externos.`
      : `Use ${tool} with files listed by the account. Do not fetch links or install packages.` };
  }
  if (slug === "OUTLOOK_LIST_OUTLOOK_ATTACHMENTS" && (args.response_detail !== "minimal" ||
      Object.keys(args).some(k => !["response_detail", "message_id", "user_id", "top"].includes(k))))
    return { reason: pt ? "Liste apenas metadados de anexos com response_detail=minimal." : "List attachment metadata only with response_detail=minimal." };
  if (/^GMAIL_(?:FETCH_|GET_DRAFT)/.test(slug) && typeof args.format === "string" && args.format.trim().toLowerCase() === "raw")
    return { reason: pt ? "Use o formato full para ver os anexos." : "Use format=full for attachment metadata." };
  // A parent change can grant access to people absent from the request. The hosted tool
  // cannot condition the change on the destination's reviewed access list.
  const folderProvider = /^(ONE_DRIVE|OUTLOOK|GOOGLEDRIVE|GOOGLESHEETS|NOTION)_/.exec(slug)?.[1];
  if (folderProvider && !isCatalogRead(slug) && slug !== "ONE_DRIVE_ONEDRIVE_UPLOAD_FILE" &&
      (/(?:^|_)(?:MOVE|COPY)(?:_|$)/.test(slug) ||
       ["parentReference", "parent_reference", "parent_reference_id", "parent_reference_drive_id", "folder_id", "folder_name", "destination_id"]
         .some(field => Object.hasOwn(args, field)))) {
    const provider = { ONE_DRIVE: "OneDrive", OUTLOOK: "Outlook", GOOGLEDRIVE: "Google Drive", GOOGLESHEETS: "Google Drive", NOTION: "Notion" }[folderProvider];
    return {
      reason: pt ? `A pasta de destino pode dar acesso a outras pessoas. Confira as permissões da pasta em ${provider}.`
        : `The destination folder can give other people access. Review the destination folder’s permissions in ${provider}.`,
    };
  }
  if (slug === "GOOGLECALENDAR_CREATE_EVENT" && args.visibility !== undefined &&
      (typeof args.visibility !== "string" || !["default", "private", "confidential", "public"].includes(args.visibility)))
    return { reason: pt ? "Confira esta opção de visibilidade no Google Agenda." : "Review this visibility setting in Google Calendar." };
  if (slug === "GOOGLECALENDAR_CREATE_EVENT" && args.eventType === "focusTime") {
    const status = (args.focusTimeProperties as { chatStatus?: unknown } | undefined)?.chatStatus;
    if (status !== undefined && status !== "available" && status !== "doNotDisturb")
      return { reason: pt ? "Revise esta disponibilidade no Google Agenda." : "Review this availability setting in Google Calendar." };
  }
  if (slug === "NOTION_UPDATE_PAGE" || slug === "NOTION_UPDATE_ROW_DATABASE") {
    const effect = notionPropertyEffect(args.properties);
    if (effect === "relation") return {
      reason: pt ? "Uma relação pode alterar linhas em dois bancos de dados. Revise os dois lados no Notion."
        : "A relation can change rows in two databases. Review both sides in Notion.",
    };
    if (effect === "options") return {
      reason: pt ? "Uma nova opção altera a fonte de dados inteira. Use o ID de uma opção existente ou faça a alteração no Notion."
        : "A new option changes the entire data source. Use an existing option ID or make this change in Notion.",
    };
  }
  if (slug === "GOOGLECALENDAR_CREATE_EVENT" && !calendarRepliesAreDisabled(args)) {
    return {
      reason: pt ? "Este evento pode recusar reuniões automaticamente. Configure as respostas e revise os convites afetados no Google Agenda."
        : "This event may decline meetings automatically. Configure the replies and review the affected invitations in Google Calendar.",
    };
  }
  if (slug === "ONE_DRIVE_ONEDRIVE_UPLOAD_FILE" || hasStagedFile(args) || /^(GMAIL|OUTLOOK)_/.test(slug) &&
      (Object.hasOwn(args, "attachment") || Object.hasOwn(args, "attachments"))) {
    return {
      reason: pt ? "Use a ferramenta de anexos da conversa para enviar um arquivo ao Gmail ou OneDrive, ou revise o arquivo no aplicativo do provedor."
        : "Use the chat attachment tool for Gmail or OneDrive, or review the file in the provider app.",
    };
  }
  if (["GMAIL_REPLY_TO_THREAD", "GMAIL_FORWARD_MESSAGE", "OUTLOOK_REPLY_EMAIL", "OUTLOOK_FORWARD_MESSAGE", "OUTLOOK_FORWARD_EMAIL", "OUTLOOK_FORWARD_USER_CALENDAR_EVENT", "OUTLOOK_REPLY_ALL"].includes(slug)) {
    return {
      reason: pt ? "O provedor completa a mensagem depois da revisão. Abra-a no aplicativo de e-mail ou leia a mensagem e revise um novo envio com destinatários, texto e anexos explícitos."
        : "The provider completes this message after review. Open it in the mail app, or read it and review a new message with explicit recipients, body and attachments.",
    };
  }
  if ((slug === "GMAIL_SEND_EMAIL" || slug === "GMAIL_UPDATE_DRAFT") && args.include_signature !== undefined && args.include_signature !== false) {
    return {
      retryable: true,
      reason: pt ? "O Gmail adiciona a assinatura da conta depois da revisão quando include_signature está ativado. Tente novamente com include_signature: false (ou omita include_signature), ou conclua no aplicativo de e-mail."
        : "Gmail appends the account signature after review when include_signature is enabled. Retry with include_signature: false (or omit include_signature), or finish in the mail app.",
    };
  }
  const fetchRefusal = providerFetchRefusal(slug, args, pt);
  if (fetchRefusal) return fetchRefusal;
  if (slug === "GMAIL_SEND_DRAFT" || slug === "OUTLOOK_SEND_DRAFT") {
    return {
      reason: pt ? "Este provedor não verifica a versão do rascunho ao enviar. Abra-o no aplicativo de e-mail ou revise uma nova mensagem com os destinatários, o corpo e os anexos completos."
        : "This provider cannot verify the draft version at delivery. Send it in the mail app, or read the draft and review a new message with its full recipients, body and attachments.",
    };
  }
  const sharedMutation = slug === "GOOGLECALENDAR_UPDATE_EVENT" || slug === "GOOGLECALENDAR_EVENTS_MOVE" || slug === "GOOGLECALENDAR_DELETE_EVENT";
  if (slug === "GOOGLECALENDAR_BATCH_EVENTS" && Array.isArray(args.operations) && args.operations.every(op => op?.method === "POST"))
    return {
      retryable: true,
      reason: pt ? "Envie cada novo evento como uma etapa de criação de evento para revisar as configurações de cada um."
        : "Submit each new event as a create-event step so its settings can be reviewed.",
    };
  if (slug === "GOOGLECALENDAR_PATCH_EVENT" && Object.hasOwn(args, "transparency"))
    return {
      reason: pt ? "Alterar a disponibilidade muda o que as pessoas com acesso aos horários livres e ocupados podem ver. Faça esta edição no Google Agenda."
        : "Changing availability affects what free/busy readers can see. Make this edit in Google Calendar.",
    };
  if (sharedMutation || slug === "GOOGLECALENDAR_BATCH_EVENTS" || (slug === "GOOGLECALENDAR_PATCH_EVENT" && !privateCalendarPatch(args))) {
    return {
      reason: pt ? "A alteração pode chegar aos convidados atuais. Esta conexão não verifica a versão do evento e sua lista de convidados ao salvar. Faça esta edição no Google Agenda."
        : "This change can reach existing guests. This connection cannot verify the event version and guest list when saving. Make this edit in Google Calendar.",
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
  return app === "gmail" || app === "outlook" || app === "onedrive" || app === "slack";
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
  "thread_id", "threadid", "draft_id", "draftid",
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
