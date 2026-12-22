// Runtime settings, enrollment reconciliation, and inbound narrowing policy owner for ClawCall.
// Existing BrokerGrants and ReadScopes remain the sole authority for model and account reads.

import {
  CLAWCALL_CALENDAR_APPS,
  defaultClawCallInboundSettings,
  defaultClawCallOutboundSettings,
  normalizeClawCallInboundSettings,
  normalizeClawCallOutboundSettings,
  type ClawCallAvailableCalendar,
  type ClawCallBrokerStatus,
  type ClawCallInboundSettings,
  type ClawCallOutboundSettings,
  type ClawCallStatus,
} from "../../shared/clawcall.ts";
import { getBrokerClient } from "../../server/broker/client.ts";
import { matchesReadVersion, pluginReadPolicy, readPolicyVersion, revokePluginReads, setPluginReadPolicy } from "../../server/connectors/plugin-consent.ts";
import { commitPluginSettings, extensionEnrollment, hasActiveExtension, lookupDisclosureGranted, publishExtensions, setLookupDisclosure } from "../../server/core/plugins.ts";
import { currentNotesConfig, listTreeSandboxed, normalizeRelativePath, resolveNotesWorker } from "../../server/notes/store.ts";
import { emit, isResetting, LOCAL_USER as uid, user } from "../../server/store/db.ts";
import { withdrawCredentialOwner } from "../../server/store/permission-commit.ts";
import { clearScheduledAccess } from "../../server/schedules/connectors.ts";
import type { NoteTreeNode } from "../../shared/types.ts";

const id = "clawcall";
const ENROLLMENT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
let verified: ClawCallBrokerStatus | undefined;
let pending: AbortController | undefined;
let failed = false;
let problem: ClawCallStatus["problem"];

const settings = () => user(uid).pluginSettings[id];
const enabled = () => !isResetting() && hasActiveExtension(uid, id);

export function setClawCallProblem(next?: ClawCallStatus["problem"]): void {
  problem = next;
}

export function currentEnrollment(): string | undefined {
  const saved = settings()?.enrollment;
  return enabled() && typeof saved === "string" && saved && verified?.signedIn && verified.enrollment === saved
    ? saved
    : undefined;
}

export function currentBrokerStatus(): ClawCallBrokerStatus | undefined {
  return currentEnrollment() ? verified : undefined;
}

export function currentInboundSettings(): ClawCallInboundSettings {
  const inboundCapable = currentBrokerStatus()?.inboundCapable === true;
  return normalizeClawCallInboundSettings(settings()?.inbound, inboundCapable);
}

export function currentOutboundSettings(): ClawCallOutboundSettings {
  return normalizeClawCallOutboundSettings(settings()?.outbound);
}

export function availableCalendars(): ClawCallAvailableCalendar[] {
  const state = user(uid);
  const out: ClawCallAvailableCalendar[] = [];
  for (const conn of state.connections) {
    if (conn.state !== "ready") continue;
    if (!CLAWCALL_CALENDAR_APPS.some((app) => app === conn.app)) continue;
    const app = conn.app as ClawCallAvailableCalendar["app"];
    const accounts = conn.accounts?.filter((a) => a.status === "active") ?? [];
    for (const acct of accounts) {
      out.push({
        app,
        appName: conn.name,
        accountId: acct.composioId || acct.id,
        label: acct.alias ? `${acct.alias} (${acct.label})` : acct.label,
        ...(acct.connectedAt !== undefined ? { connectedAt: acct.connectedAt } : {}),
      });
    }
  }
  return out;
}

function flattenMarkdownPaths(nodes: readonly NoteTreeNode[], out: string[] = []): string[] {
  for (const node of nodes) {
    if (node.kind === "folder" && node.children) flattenMarkdownPaths(node.children, out);
    else if (node.kind === "note" && node.path.toLowerCase().endsWith(".md")) out.push(node.path);
    if (out.length >= 200) break;
  }
  return out;
}

export async function listBuiltInNotePaths(): Promise<string[]> {
  const cfg = currentNotesConfig(uid);
  if (cfg.provider !== "builtin") return [];
  try {
    const worker = resolveNotesWorker(uid, "read");
    if (worker.obsidian) return [];
    const tree = await listTreeSandboxed(worker.request, worker.root);
    return flattenMarkdownPaths(tree);
  } catch {
    return [];
  }
}

export async function status(includeNotePaths = false): Promise<ClawCallStatus> {
  const live = currentBrokerStatus();
  const connected = Boolean(live?.signedIn);
  const notesCfg = currentNotesConfig(uid);
  const availableNotePaths = includeNotePaths && connected ? await listBuiltInNotePaths() : [];
  return {
    connected,
    ...(connected ? {
      authMode: live?.authMode,
      keyPrefix: live?.keyPrefix,
      inboundCapable: live?.inboundCapable === true,
      reservedNumber: live?.reservedNumber,
      answeringNumbers: live?.answeringNumbers,
      readVersion: readPolicyVersion(uid, id),
    } : {}),
    readPolicy: connected ? pluginReadPolicy(uid, id) : "each",
    disclosurePolicy: lookupDisclosureGranted(user(uid), id, currentEnrollment()) ? "trust" : "ask",
    signIn: pending ? "waiting" : failed ? "failed" : "idle",
    inbound: connected ? currentInboundSettings() : defaultClawCallInboundSettings(false),
    outbound: connected ? currentOutboundSettings() : defaultClawCallOutboundSettings(),
    availableCalendars: availableCalendars(),
    availableNotePaths,
    notesProvider: notesCfg.provider,
    ...(problem ? { problem } : {}),
  };
}

async function fetchBrokerStatus(): Promise<ClawCallBrokerStatus | undefined> {
  return getBrokerClient().call<ClawCallBrokerStatus>("clawcall.status");
}

export async function verifyConnection(): Promise<string | undefined> {
  const saved = typeof settings()?.enrollment === "string" ? String(settings()?.enrollment) : undefined;
  if (!enabled() || !saved) return undefined;
  const rev = extensionEnrollment(uid, id);
  // Treat a transient lookup failure as keeping the saved enrollment; the broker checks again before every call.
  const active = await fetchBrokerStatus().catch(() => verified);
  if (!enabled() || extensionEnrollment(uid, id) !== rev || settings()?.enrollment !== saved) return undefined;
  verified = active?.signedIn && active.enrollment === saved ? active : undefined;
  return verified?.enrollment;
}

export async function restoreConnection(): Promise<void> {
  verified = undefined;
  problem = undefined;
  const saved = typeof settings()?.enrollment === "string" ? String(settings()?.enrollment) : undefined;
  const savedSince = settings()?.readSince;
  const hasValidSince = typeof savedSince === "number" && Number.isSafeInteger(savedSince) && savedSince > 0;
  const active = await fetchBrokerStatus().catch(() => (enabled() && saved ? verified : undefined));
  if (active?.signedIn && enabled() && saved && hasValidSince && active.enrollment === saved) {
    verified = active;
  } else if (active?.signedIn || saved) {
    await disconnect();
  }
}

export function setPolicy(policy: ClawCallStatus["readPolicy"], readVersion: unknown): boolean {
  if (!enabled() || !currentEnrollment() || !matchesReadVersion(uid, id, policy, readVersion)) return false;
  setPluginReadPolicy(uid, id, policy);
  return true;
}

export async function setDisclosurePolicy(policy: ClawCallStatus["disclosurePolicy"], readVersion?: unknown): Promise<boolean> {
  if (policy === "ask") {
    setLookupDisclosure(uid, id);
    return true;
  }
  if (!enabled() || !matchesReadVersion(uid, id, "allow", readVersion)) return false;
  const target = await verifyConnection();
  if (!target) return false;
  setLookupDisclosure(uid, id, target);
  return true;
}

export function setInboundSettings(raw: unknown): ClawCallInboundSettings {
  const live = currentBrokerStatus();
  const normalized = normalizeClawCallInboundSettings(raw, live?.inboundCapable === true);
  // Verify pinned calendar accounts match live connected accounts.
  const liveCals = availableCalendars();
  const checkedAccounts = normalized.calendarAvailability.accounts.filter((sel) =>
    liveCals.some((c) => c.app === sel.app && c.accountId === sel.accountId && (sel.connectedAt === undefined || c.connectedAt === sel.connectedAt)),
  );
  // Verify allowed note paths are strictly normalized relative Markdown paths.
  const checkedPaths: string[] = [];
  for (const p of normalized.notes.allowedPaths) {
    try {
      const clean = normalizeRelativePath(p, { requireMarkdown: true });
      if (clean && !checkedPaths.includes(clean)) checkedPaths.push(clean);
    } catch {
      // Drop invalid paths silently.
    }
  }
  const next: ClawCallInboundSettings = {
    ...normalized,
    calendarAvailability: {
      ...normalized.calendarAvailability,
      accounts: checkedAccounts,
      enabled: normalized.calendarAvailability.enabled && checkedAccounts.length > 0,
    },
    notes: {
      ...normalized.notes,
      allowedPaths: checkedPaths,
      enabled: normalized.notes.enabled && checkedPaths.length > 0,
    },
  };
  if (next.mode === "live-lookups" && !live?.inboundCapable) {
    next.mode = "off";
  }
  commitPluginSettings(uid, id, { inbound: next }, { inbound: defaultClawCallInboundSettings(false) });
  return next;
}

export function setOutboundSettings(raw: unknown): ClawCallOutboundSettings {
  const next = normalizeClawCallOutboundSettings(raw);
  commitPluginSettings(uid, id, { outbound: next }, { outbound: defaultClawCallOutboundSettings() });
  publishExtensions(uid);
  return next;
}

export function cancelSignIn(): void {
  pending?.abort();
  pending = undefined;
  failed = false;
}

function saveNewEnrollment(brokerStatus: ClawCallBrokerStatus): void {
  if (!brokerStatus.signedIn || typeof brokerStatus.enrollment !== "string" || !ENROLLMENT_UUID_RE.test(brokerStatus.enrollment)) {
    throw new Error("ClawCall did not return a valid session.");
  }
  const cleanStatus: ClawCallBrokerStatus = {
    signedIn: true,
    enrollment: brokerStatus.enrollment,
    authMode: brokerStatus.authMode,
    ...(brokerStatus.keyPrefix ? { keyPrefix: brokerStatus.keyPrefix } : {}),
    inboundCapable: brokerStatus.inboundCapable === true,
    ...(brokerStatus.reservedNumber ? { reservedNumber: brokerStatus.reservedNumber } : {}),
    ...(brokerStatus.answeringNumbers ? { answeringNumbers: brokerStatus.answeringNumbers } : {}),
  };
  verified = cleanStatus;
  problem = undefined;
  const freshInbound = defaultClawCallInboundSettings(cleanStatus.inboundCapable === true);
  const next = {
    enrollment: cleanStatus.enrollment,
    readSince: Date.now(),
    readPolicy: undefined,
    disclosurePolicy: undefined,
    disclosureTrustEnrollment: undefined,
    inbound: freshInbound,
    outbound: defaultClawCallOutboundSettings(),
  };
  commitPluginSettings(uid, id, next, next);
  revokePluginReads(uid, id);
  publishExtensions(uid);
}

export function startSignIn(again = false): Promise<string> {
  const prev = currentEnrollment();
  if (!enabled() || pending || (prev && !again)) throw new Error("ClawCall cannot start another sign-in.");
  const owner = (pending = new AbortController());
  failed = false;
  let resolveUrl!: (url: string) => void;
  let rejectUrl!: (err: unknown) => void;
  const ready = new Promise<string>((resolve, reject) => {
    resolveUrl = resolve;
    rejectUrl = reject;
  });
  let shown = false;
  void getBrokerClient()
    .call<ClawCallBrokerStatus>("clawcall.start", {}, {
      signal: owner.signal,
      onEvent: (raw) => {
        if (pending !== owner || !raw || typeof raw !== "object") return;
        const ev = raw as { status?: string; url?: string };
        if (ev.status === "waiting" && typeof ev.url === "string" && !shown) {
          shown = true;
          resolveUrl(ev.url);
        }
      },
    })
    .then((brokerStatus) => {
      if (pending !== owner) return;
      saveNewEnrollment(brokerStatus);
    })
    .catch((err) => {
      if (pending === owner) {
        failed = true;
        if (!shown) rejectUrl(err);
      }
    })
    .finally(() => {
      if (pending === owner) pending = undefined;
    });
  return ready;
}

export async function saveApiKey(rawKey: string): Promise<ClawCallBrokerStatus> {
  if (!enabled()) throw new Error("Enable ClawCall first.");
  cancelSignIn();
  await getBrokerClient().call("clawcall.saveApiKey", { apiKey: rawKey });
  const brokerStatus = await fetchBrokerStatus();
  if (!brokerStatus?.signedIn || !brokerStatus.enrollment) {
    throw new Error("ClawCall did not return a valid session.");
  }
  saveNewEnrollment(brokerStatus);
  return brokerStatus;
}

function revokeRuntime(): void {
  verified = undefined;
  problem = undefined;
  const clear = {
    enrollment: undefined,
    readSince: undefined,
    readPolicy: undefined,
    disclosurePolicy: undefined,
    disclosureTrustEnrollment: undefined,
    inbound: undefined,
    outbound: undefined,
  };
  try {
    commitPluginSettings(uid, id, clear, clear);
  } finally {
    revokePluginReads(uid, id);
    if (clearScheduledAccess(user(uid), id)) emit(uid, { type: "settings", settings: user(uid).settings });
  }
}

export async function disconnect(): Promise<void> {
  cancelSignIn();
  await withdrawCredentialOwner({
    revokeRuntime,
    eraseVault: () => getBrokerClient().call("clawcall.disconnect"),
    cleanup: () => { publishExtensions(uid); },
  });
}

export function syncEntitlementFromSettings(rawSettings: unknown): void {
  const live = currentBrokerStatus();
  if (!live || !rawSettings || typeof rawSettings !== "object") return;
  const inbound = (rawSettings as Record<string, unknown>).inbound;
  const capable = Boolean(inbound && typeof inbound === "object" && (inbound as Record<string, unknown>).enabled === true);
  if (capable !== live.inboundCapable) {
    verified = { ...live, inboundCapable: capable };
  }
}
