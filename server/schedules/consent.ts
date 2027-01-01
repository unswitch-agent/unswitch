// A stopped run has no live decision waiter. Keep just the permission evidence
// for its latest stop, never the RunSession, tool arguments or an execute callback.
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { scheduledPermissionMode, type RememberOffer } from "../../shared/consent-registry.ts";
import type { ReadReceipt } from "../../shared/dispatch-permissions.ts";
import { formatAccountLabel } from "../../shared/format.ts";
import { stopEvidence } from "../../shared/schedule-stop.ts";
import type { Chat, ScheduleApproval, ScheduledTask } from "../../shared/types.ts";
import { composioDisclosureBinding } from "../connectors/composio/policy.ts";
import { canWidenConnectionPolicy, connectionIsOff, connectionPolicyBinding } from "../connectors/connection-permissions.ts";
import { showInvisible } from "../connectors/review-card.ts";
import { applyPermissionReceipt } from "../connectors/permission-receipt.ts";
import type { ReadReview } from "../connectors/read-policy.ts";
import { extensionEnrollment, hasActiveExtension } from "../core/plugins.ts";
import type { ApprovalRequest, Review, ToolSpec } from "../core/tools.ts";
import { effectiveChatModel, modelSelectionKey } from "../disclosure/model-transfer.ts";
import { commitConsent } from "../engine/remember.ts";
import { permissionRevision } from "../security/permission-revision.ts";
import { emit, isResetting, newId, user } from "../store/db.ts";
import { modelDisclosureBinding } from "../store/model-context.ts";
import { canScheduleConnector, scheduledAccessSignal } from "./connectors.ts";
import { publishSchedules } from "./store.ts";

type ActionReview = Extract<Review, { outcome: "ask" }>;
interface PendingPermission {
  stop: ScheduleApproval;
  chat: Chat;
  binding: string;
  access?: AbortSignal;
  account?: ReadReview["accountConsent"];
  grants?: NonNullable<ActionReview["grant"]>[];
  folder?: ApprovalRequest["folderPermission"];
  target?: string;
  verifyTarget?: ToolSpec["targetIdentity"];
  saving?: boolean;
}

const pending = new WeakMap<ScheduledTask, PendingPermission>();

/** Release the old enrollment evidence even when the next run needs no approvals. */
export function discardSchedulePermission(task: ScheduledTask) {
  const entry = pending.get(task);
  if (!entry) return;
  delete entry.stop.permissionId;
  pending.delete(task);
}

function ownerBinding(uid: string, offer: RememberOffer) {
  const state = user(uid);
  const connection = (app: string) => {
    const conn = state.connections.find(c => c.app === app);
    if (!conn || conn.state !== "ready" || connectionIsOff(conn) || !canWidenConnectionPolicy(conn) ||
        !canScheduleConnector(state, app)) return;
    return connectionPolicyBinding(conn);
  };
  const plugin = (id: string) => {
    if (hasActiveExtension(uid, id, { scheduled: true })) return extensionEnrollment(uid, id);
  };
  switch (offer.kind) {
    case "account-read-auto":
    case "attachment-storage":
    case "standing":
    case "sensitive": return connection(offer.app);
    case "model-disclosure": return modelDisclosureBinding(state);
    case "folder-write": return offer.scheduled ? offer.path : undefined;
    case "health-read-auto": return offer.target.scheduled ? plugin(offer.target.provider) : undefined;
    case "plugin-read-auto": return plugin(offer.target.pluginId);
    case "disclosure-trust": {
      const { target } = offer;
      switch (target.kind) {
        case "connection": return connection(target.app);
        case "plugin": return plugin(target.pluginId);
        case "composio": return target.scheduled && canScheduleConnector(state, "composio") ? composioDisclosureBinding(state) : undefined;
        case "mcp": {
          const server = state.mcpServers.find(s => s.id === target.serverId);
          if (server?.enabled && canScheduleConnector(state, "mcp:" + server.id)) {
            return [permissionRevision(server), server.access, server.disclosurePolicy, server.disclosureTrustEnrollment];
          }
          return;
        }
        case "other-app": {
          const app = state.otherApps.find(a => a.id === target.id);
          if (app && canScheduleConnector(state, "other:" + app.id)) return [permissionRevision(app), app.access, app.disclosurePolicy];
          return;
        }
        case "web": return; // Only the broker can approve a freshly displayed web request.
        default: return target satisfies never;
      }
    }
    case "web-scope":
    case "other-app-chat":
    case "browser-site": return;
    default: return offer satisfies never;
  }
}

function bindingFor(uid: string, task: ScheduledTask, chat: Chat, stop: ScheduleApproval) {
  if (!(stop.remember || stop.refused) || stop.oneTimeReason || stop.savedConsent || task.needsImportReview || task.needsProjectSelection ||
      task.lastRunChatId !== chat.id || chat.scheduledTaskId !== task.id || chat.todayRunId || task.projectId !== chat.projectId) return;
  // The vault checks the enrollment behind its own offer.
  const owner = stop.remember ? ownerBinding(uid, stop.remember) : "vault";
  if (owner === undefined) return;
  const state = user(uid);
  const [first] = state.messages[chat.id] ?? [];
  // A plugin's run has no request in its chat.
  if (!first || (task.plugin ? first.role !== "assistant" : first.text !== task.prompt) || modelSelectionKey(task.model) !== modelSelectionKey(chat.model)) return;
  return createHash("sha256").update(JSON.stringify([permissionRevision(task), task.prompt, task.model, task.projectId, task.runCount,
    modelSelectionKey(effectiveChatModel(state, chat)), { ...stop, permissionId: undefined }, owner])).digest("hex");
}

export function offerSchedulePermission(uid: string, chat: Chat, stop: ScheduleApproval,
  spec: Pick<ToolSpec, "targetIdentity" | "app" | "pluginId" | "scheduledConnector" | "scheduledScopes">,
  args: unknown, review: ActionReview | ReadReview, target?: string) {
  const offer = stop.remember;
  const mode = offer && scheduledPermissionMode(offer);
  if (!offer || (mode !== "shared" && mode !== "scheduled")) return;
  const state = user(uid);
  const task = state.schedules.find(t => t.id === chat.scheduledTaskId);
  if (!task || task.lastRunStatus !== "running") return;
  const binding = bindingFor(uid, task, chat, stop);
  if (!binding) return;
  const entry: PendingPermission = { stop, chat, binding };
  if (offer.kind !== "model-disclosure") {
    entry.access = scheduledAccessSignal(state, spec, args);
    if (entry.access.aborted) return;
  }
  if (offer.kind === "account-read-auto" || offer.kind === "attachment-storage") {
    if (!("accountConsent" in review) || review.accountConsent?.offer !== offer) return;
    entry.account = structuredClone(review.accountConsent);
  } else if (offer.kind === "standing" || offer.kind === "sensitive") {
    const grants = offer.kind === "sensitive" && "sensitiveGrants" in review ? review.sensitiveGrants : review.grant ? [review.grant] : [];
    if (!grants?.length || grants.some(g => g.app !== offer.app)) return;
    entry.grants = structuredClone(grants);
  } else if (offer.kind === "folder-write") {
    if (!review.request.folderPermission) return;
    entry.folder = structuredClone(review.request.folderPermission);
  } else if (offer.kind === "plugin-read-auto" || offer.kind === "health-read-auto" ||
      (offer.kind === "disclosure-trust" && (offer.target.kind === "plugin" || offer.target.kind === "mcp"))) {
    if (!target || !spec.targetIdentity) return;
    entry.target = target;
    entry.verifyTarget = spec.targetIdentity;
  }
  stop.permissionId = newId("permission");
  pending.set(task, entry);
}

/** The vault named the permission it was missing and alone can save it. Keep only which stop may ask for that. */
export function offerRefusedPermission(uid: string, chat: Chat, stop: ScheduleApproval, access?: AbortSignal) {
  const task = user(uid).schedules.find(t => t.id === chat.scheduledTaskId);
  if (!stop.refused || !task || task.lastRunStatus !== "running" || access?.aborted) return;
  const binding = bindingFor(uid, task, chat, stop);
  if (!binding) return;
  stop.permissionId = newId("permission");
  pending.set(task, { stop, chat, binding, access });
}

/** Older versions recorded no private grant evidence. Only the app-wide trust
 * setting can be offered afresh from a matching, still-connected destination.
 * Never reconstruct an account grant, action, or file permission from labels. */
export function refreshScheduleDisclosureOffers(uid: string) {
  const state = user(uid);
  for (const task of state.schedules) {
    const stop = task.stoppedFor;
    const offer = stop?.remember;
    if (!stop || stop.savedConsent || stop.oneTimeReason || task.lastRunStatus !== "needs-approval" ||
        !task.lastRunAt || !task.lastRunChatId || offer?.kind !== "disclosure-trust" || offer.target.kind !== "connection") continue;
    const { target } = offer;
    const chat = state.chats.find(c => c.id === task.lastRunChatId);
    const last = state.messages[task.lastRunChatId]?.at(-1);
    if (!chat || chat.running || last?.role !== "assistant" || JSON.stringify(last.stoppedFor) !== JSON.stringify(stop)) continue;
    const conn = state.connections.find(c => c.app === target.app);
    if (!conn || conn.name !== target.label || conn.disclosurePolicy === "trust" ||
        (stop.app !== conn.app && stop.app !== "composio")) continue;
    const active = conn.accounts?.filter(a => a.status === "active") ?? [];
    const ranAt = task.lastRunAt;
    if (!active.length || active.some(a => !a.connectedAt || a.connectedAt > ranAt) ||
        !active.some(a => showInvisible(formatAccountLabel(a)) === stop.account)) continue;
    const binding = bindingFor(uid, task, chat, stop);
    const access = scheduledAccessSignal(state, {
      app: conn.app, scheduledScopes: () => conn.connector === "composio" ? ["composio"] : [],
    }, {});
    if (!binding || access.aborted) continue;
    stop.permissionId = newId("permission");
    last.stoppedFor = stop;
    pending.set(task, { chat, stop, binding, access });
  }
}

function commitOffer(uid: string, offer: RememberOffer, entry: PendingPermission, current: () => boolean) {
  // Only a freshly displayed, attended request can save these.
  if (scheduledPermissionMode(offer) === "manual" || scheduledPermissionMode(offer) === "unavailable") return false;
  return commitConsent(uid, offer.kind, offer, {
    scheduled: true, current, grants: entry.grants, account: entry.account, folder: entry.folder, target: entry.target,
    modelProvider: effectiveChatModel(user(uid), entry.chat)?.provider,
  });
}

/** `evidence` is what the browser signed. `commitVault` saves it in the vault, or throws. */
export async function saveSchedulePermission(uid: string, { taskId, chatId, permissionId, evidence, commitVault }: {
  taskId: string; chatId: string; permissionId: string; evidence: Record<string, unknown>; commitVault: () => Promise<ReadReceipt | undefined>;
}) {
  const state = user(uid);
  const task = state.schedules.find(t => t.id === taskId);
  const entry = task && pending.get(task);
  if (!task || !entry || entry.saving || entry.chat.id !== chatId || entry.stop.permissionId !== permissionId) return false;
  const { chat, stop } = entry;
  const message = state.messages[chatId]?.at(-1);
  const current = () => stop.permissionId === permissionId && !isResetting() && user(uid) === state && state.schedules.includes(task) &&
    pending.get(task) === entry && !entry.access?.aborted && task.lastRunStatus === "needs-approval" &&
    task.stoppedFor === stop && state.chats.includes(chat) && !chat.running && message?.stoppedFor === stop &&
    state.messages[chatId]?.at(-1) === message && bindingFor(uid, task, chat, stop) === entry.binding;
  if (message?.role !== "assistant" || !current()) return false;
  // Compare what the browser received. JSON drops keys with no value.
  const needed: unknown = JSON.parse(JSON.stringify(stopEvidence(stop)));
  if (!isDeepStrictEqual(evidence, needed)) return false;
  entry.saving = true;
  try {
    // These identities describe enrollments. No tool payload is replayed or retained.
    if (entry.verifyTarget && (await entry.verifyTarget({}, {
      userId: uid, chatId, chatTitle: chat.title, projectId: chat.projectId, memoryAllowed: false, scheduled: true,
    }) !== entry.target || !current())) return false;
    // The vault goes first. If the runtime then cannot save, the next run asks again, which is safe.
    const receipt = Object.keys(evidence).length ? await commitVault() : undefined;
    if (stop.refused) {
      if (receipt) await applyPermissionReceipt(uid, receipt, true);
    } else if (!stop.remember || !await commitOffer(uid, stop.remember, entry, current)) return false;
    if (pending.get(task) === entry) discardSchedulePermission(task);
    stop.savedConsent = true;
    emit(uid, { type: "message.upsert", chatId, message });
    publishSchedules(uid);
    return true;
  } finally {
    entry.saving = false;
  }
}
