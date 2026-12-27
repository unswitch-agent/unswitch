// Today can only narrow the trusted scheduled-run policy. A saved change grant does
// not authorize an action unless it is also in the current, confirmed assignment.
import { normalizeRecipientEmail } from "../../shared/mail-address.ts";
import { isRecord } from "../../shared/record.ts";
import { recipientSendScopes } from "../../shared/sensitive-changes.ts";
import { isDirectApp, type AppId, type Connection, type TodayAccount, type TodayScope } from "../../shared/types.ts";
import { connectionIsOff } from "../connectors/connection-permissions.ts";
import { activeAccounts, providerAccountSelector } from "../connectors/composio/account-routing.ts";
import { plannedCalls } from "../connectors/composio/dispatch.ts";
import { hasAlternateAccount, isCatalogRead } from "../connectors/composio/operations.ts";
import { parameterCoverage } from "../connectors/composio/parameters.ts";
import { hostedChangeScopes } from "../connectors/composio/sensitive-changes.ts";
import { appForSlug } from "../connectors/composio/toolkits.ts";
import { isDirectMailApp, MAIL_PROFILES } from "../connectors/direct/mail-rules.ts";
import { resolveDirectAccounts } from "../connectors/direct/store.ts";
import type { ToolSpec } from "../core/tools.ts";
import { canScheduleConnector, canScheduleTool, scheduledAccessBinding } from "../schedules/connectors.ts";
import type { UserState } from "../store/db.ts";

function selected(scope: TodayScope, conn: Connection, id: string, connectedAt?: number) {
  return scope.accounts.find(a => a.app === conn.app && a.accountId === id && a.connectedAt === connectedAt);
}

/** Never expose a connection's default label, inactive siblings or other accounts. */
export function todayConnections(state: UserState, scope: TodayScope): Connection[] {
  return state.connections.flatMap(conn => {
    if (conn.state !== "ready" || connectionIsOff(conn) || !canScheduleConnector(state, conn.app) ||
        (!isDirectApp(conn.app) && !canScheduleConnector(state, "composio"))) return [];
    const accounts = activeAccounts(conn).filter(a => (isDirectApp(conn.app) || a.composioId) &&
      selected(scope, conn, a.id, a.connectedAt));
    return accounts.length ? [{ ...conn, account: undefined, accounts }] : [];
  });
}

/** Run before discovery so an unselected service never gets a discovery request. */
export function todayConnector(scope: TodayScope, id: string): boolean {
  if (id === "notes") return scope.notes;
  if (id === "memory") return scope.memory || !!scope.projectId;
  if (id === "documents" || id === "today") return true;
  return scope.accounts.some(a => id === "composio" ? !isDirectApp(a.app) : id === a.app);
}

/** A later model request may contain evidence from any of the selected sources. */
export function todayAccessBinding(state: UserState, scope: TodayScope) {
  const ids = new Set<string>(scope.accounts.map(account => account.app));
  for (const id of ["memory", "notes", "composio", "documents"]) if (todayConnector(scope, id)) ids.add(id);
  const scheduled = scheduledAccessBinding(state, { scheduledConnector: "today", scheduledScopes: () => [...ids] }, {});
  const selectors = scope.accounts.map(a => state.connections.find(c => c.app === a.app)?.accounts?.find(b => b.id === a.accountId)?.composioId);
  return JSON.stringify([scope.projectId, scope.accounts, selectors, scheduled, ids.has("memory") && state.settings.memoryEnabled]);
}

const localOutputs = new Set(["create_document", "create_presentation", "create_spreadsheet"]);
const notesReads = new Set(["notes_list", "notes_read", "notes_search"]);
const metadata = new Set(["connector_catalog", "COMPOSIO_GET_TOOL_SCHEMAS"]);
const batch = "COMPOSIO_MULTI_EXECUTE_TOOL";
const accountReads: Partial<Record<AppId, readonly string[]>> = {
  "icloud-drive": ["icloud_drive_list", "icloud_drive_search", "icloud_drive_read"],
  dropbox: ["dropbox_list", "dropbox_search", "dropbox_read", "dropbox_versions", "dropbox_sharing"],
  "mac-calendar": ["mac_calendar_list_calendars", "mac_calendar_list_events"],
  "caldav-calendar": ["caldav_calendar_list_calendars", "caldav_calendar_list_events"],
  "icloud-calendar": ["icloud_calendar_list_calendars", "icloud_calendar_list_events"],
  "google-drive": ["google_drive_read_files"],
  gmail: ["gmail_read_attachments"],
  outlook: ["outlook_read_attachments"],
};
const directReads = new Set(["list_folders", "search", "read", "read_attachments"]);

/** A narrow name and owner allowlist. Do not infer a read or a write from the model's wording. */
export function todayToolAvailable(state: UserState, scope: TodayScope, spec: ToolSpec): boolean {
  const { name, app } = spec;
  // Account-specific readers have static dependencies, such as Documents for extracting attachments.
  const selectedApp = scope.accounts.some(a => a.app === app);
  if (spec.pluginId || !canScheduleTool(state, spec, selectedApp ? {} : undefined)) return false;
  if (name === "today_report") return spec.scheduledConnector === "today";
  if (name === "recall") return scope.memory && state.settings.memoryEnabled && spec.scheduledConnector === "memory";
  if (name === "search_chats" || name === "search_saved_files") return !!scope.projectId && state.settings.memoryEnabled && spec.scheduledConnector === "memory";
  if (localOutputs.has(name) || name === "read_chat_file") return spec.scheduledConnector === "documents";
  if (name === "notes_write") return scope.notes && app === "notes" && scope.action?.app === "notes" && scope.action.kind === "write";
  if (notesReads.has(name)) return scope.notes && app === "notes";
  if (metadata.has(name) || name === batch) return spec.scheduledConnector === "composio" && todayConnector(scope, "composio") &&
    (name !== batch || !!providerAccountSelector(spec.parameters));
  if (!app || !selectedApp) return false;
  if (isDirectMailApp(app)) {
    const prefix = MAIL_PROFILES[app].prefix + "_";
    return name.startsWith(prefix) && (directReads.has(name.slice(prefix.length)) ||
      (name === prefix + "send" && scope.action?.kind === "send" && scope.action.app === app));
  }
  return scope.accounts.some(a => a.app === app && accountReads[a.app]?.includes(name));
}

/** Keep the advertised contract consistent with the mandatory account selector. */
export function todayTool(scope: TodayScope, spec: ToolSpec): ToolSpec {
  if (spec.name === batch) return {
    ...spec,
    description: `Run one verified operation from connector_catalog. Use the exact selected account ID in tools[0].${providerAccountSelector(spec.parameters)}, outside arguments.`,
  };
  const schema = spec.parameters;
  if (!isRecord(schema) || !isRecord(schema.properties)) return spec;
  const { properties } = schema;
  if (spec.name === "connector_catalog") {
    const apps = [...new Set(scope.accounts.filter(a => !isDirectApp(a.app)).map(a => a.app))];
    return {
      ...spec,
      description: "Look up verified operations in one selected app. Only request send for an assigned delivery.",
      parameters: { ...schema, properties: { ...properties, app: { type: "string", enum: apps },
        operation: { type: "string", enum: scope.action?.kind === "send" ? ["read", "send"] : ["read"] } } },
    };
  }
  if (!spec.app || !scope.accounts.some(a => a.app === spec.app) || !properties.account) return spec;
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  required.add("account");
  return { ...spec, parameters: { ...schema, required: [...required], properties: {
    ...properties, account: { type: "string", description: "Exact account ID shown in Selected accounts." },
  } } };
}

function route(state: UserState, scope: TodayScope, app: AppId, selector: unknown): TodayAccount | undefined {
  if (typeof selector !== "string" || !selector.length) return;
  const conn = state.connections.find(c => c.app === app);
  if (!conn || conn.state !== "ready" || connectionIsOff(conn) || !canScheduleConnector(state, app)) return;
  if (isDirectApp(app)) {
    // Require the account ID, even if the provider could resolve a missing selector today.
    const [account] = resolveDirectAccounts(app, conn.name, selector, { requireSingle: true });
    if (!account || account.id !== selector || !activeAccounts(conn).some(a => a.id === selector && a.connectedAt === account.connectedAt)) return;
    return selected(scope, conn, selector, account.connectedAt);
  }
  if (!canScheduleConnector(state, "composio")) return;
  const matches = activeAccounts(conn, selector);
  if (matches.length !== 1 || matches[0]?.composioId !== selector) return;
  return selected(scope, conn, matches[0].id, matches[0].connectedAt);
}

function permitsSlug(scope: TodayScope, slug: string, app: AppId) {
  if (isCatalogRead(slug)) {
    // Channel-scoped access requires an exact history request, never workspace-wide search.
    return app !== "slack" || slug === "SLACK_FETCH_CONVERSATION_HISTORY" ||
      scope.accounts.some(a => a.app === "slack" && !a.channels?.length);
  }
  return scope.action?.kind === "send" && scope.action.app === app &&
    (slug === "GMAIL_SEND_EMAIL" || slug === "OUTLOOK_SEND_EMAIL");
}

type TodayCall = "local" | "read" | "action";

function singleRecipient(args: Record<string, unknown>, target: string, gmail = false) {
  const address = gmail ? args.recipient_email : args.to;
  // A reusable grant can cover repeated recipients. This assignment covers exactly one To address.
  return !!normalizeRecipientEmail(target) && address === target && ["cc", "bcc", "cc_emails", "bcc_emails", "extra_recipients"]
    .every(key => args[key] === undefined || args[key] === "" || (Array.isArray(args[key]) && !args[key].length));
}

/** Classify before review and again at dispatch. Deny all unverified and malformed calls. */
export function todayCall(state: UserState, scope: TodayScope, spec: ToolSpec, args: unknown): TodayCall | undefined {
  if (!isRecord(args) || !todayToolAvailable(state, scope, spec)) return;
  const { name } = spec;
  const action = scope.action;
  try {
    if (name === "today_report" || localOutputs.has(name)) return "local";
    if (name === "notes_write") return action && args.path === action.target ? "action" : undefined;
    if (notesReads.has(name) || name === "recall" || name === "search_chats" || name === "search_saved_files" || name === "read_chat_file") return "read";
    if (name === "connector_catalog") {
      if (!scope.accounts.some(a => a.app === args.app && !isDirectApp(a.app))) return;
      if (args.operation === "read" || (args.operation === "send" && action?.kind === "send" && action.app === args.app)) return "local";
      return;
    }
    if (name === "COMPOSIO_GET_TOOL_SCHEMAS") {
      if (!Array.isArray(args.tool_slugs) || !args.tool_slugs.length) return;
      return args.tool_slugs.every((slug: unknown) => {
        if (typeof slug !== "string") return false;
        const app = appForSlug(slug, state.knownComposioToolkits);
        return app && scope.accounts.some(a => a.app === app) && permitsSlug(scope, slug, app);
      }) ? "local" : undefined;
    }
    if (name === batch) {
      // One operation per call keeps evidence, retries, and action receipts unambiguous.
      const calls = plannedCalls(args);
      if (calls.length !== 1) return;
      const [call] = calls;
      if (!call) return;
      const app = appForSlug(call.slug, state.knownComposioToolkits);
      if (!app || !permitsSlug(scope, call.slug, app) || hasAlternateAccount(app, call.args) ||
          parameterCoverage(call.slug, call.args) !== "verified") return;
      const source = route(state, scope, app, call.account);
      if (!source) return;
      if (source.channels?.length && app === "slack" && (call.slug !== "SLACK_FETCH_CONVERSATION_HISTORY" ||
          typeof call.args.channel !== "string" || !source.channels.includes(call.args.channel))) return;
      if (isCatalogRead(call.slug)) return "read";
      if (!action || action.accountId !== source.accountId || !singleRecipient(call.args, action.target, app === "gmail")) return;
      const recipients = hostedChangeScopes(call.slug, call.args, "send");
      if (recipients?.length === 1 && recipients[0]?.effect === "sendMail" && recipients[0].target === normalizeRecipientEmail(action.target)) return "action";
      return;
    }
    const account = scope.accounts.find(a => a.app === spec.app);
    if (!account) return;
    const source = route(state, scope, account.app, args.account);
    if (!source) return;
    if (!name.endsWith("_send")) return "read";
    if (!action || action.accountId !== source.accountId || !singleRecipient(args, action.target)) return;
    if (action.reviewedDraft && (args.body !== action.reviewedDraft.body || args.subject !== action.reviewedDraft.subject ||
        Object.keys(args).some(k => !["account","to","subject","body"].includes(k)))) return;
    const recipients = recipientSendScopes([args.to, args.cc, args.bcc]);
    if (recipients.length === 1 && recipients[0]?.target === normalizeRecipientEmail(action.target)) return "action";
  } catch {
    // Account resolution errors can include unselected account labels. Report only a generic refusal.
    return;
  }
}
