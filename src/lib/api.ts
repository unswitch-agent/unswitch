import type { TileRefresh } from "@unswitch/cards/tiles";
import type { ServerRequest } from "../../shared/own-server.ts";
import type { ScheduledReadChoice } from "../../shared/scheduled-connectors.ts";
import type { DispatchChoice, DispatchPermission, DispatchPermissions } from "../../shared/dispatch-permissions.ts";
import type { SensitiveChange } from "../../shared/sensitive-changes.ts";
import type { ChatReadPlugin } from "../../shared/consent-registry.ts";
import type { StopEvidence } from "../../shared/schedule-stop.ts";
import type { LocalLlmStatus } from "../../shared/local-llm.ts";
// Typed HTTP client for the local runtime API.
// Also exports `apiRequest` so frontend plugin panels can call their `/api/plugins/<id>/*` routes.

import type { Dock, DockChange, DockSummary } from "../../shared/docks.ts";
import type { AlertsHere, PhonePush } from "../../shared/alerts.ts";
import type { Handed } from "../../shared/handed-files.ts";
import type { ExportedSkill, SavedSkill, ShownSkill, SkillDraft, SkillStart, SkillText } from "../../shared/saved-skills.ts";
import type { ScreenReply } from "../../shared/screen.ts";
import type { WebRule } from "../../shared/web-policy.ts";
import { browserRequestText, browserWrapText, listenerProofText, REQUEST_KEY_HEADER } from "../../shared/brand.ts";
import type {
  AccessLevel,
  AccountReadGrant,
  DisclosurePolicy,
  ReadPolicy,
  StandingGrant,
  AppId,
  ArtifactSearchResponse,
  AutostartStatus,
  UpdateCheckResult,
  Bootstrap,
  BuiltInConnectorId,
  WebPermission,
  Chat,
  ChatMessage,
  ComposioAppLookupResult,
  Connection,
  CustomMcpServer,
  CustomMcpServerInput,
  DataImportResponse,
  DecisionBody,
  DirectConnectInput,
  FolderGrant,
  FolderListing,
  HealthPermissionPolicy,
  HealthProvider,
  HealthReadPolicy,
  ICloudDriveProbe,
  MacCalendarChoice,
  McpTestResult,
  Memory,
  MemoryKind,
  MemoryScope,
  MemorySearchStatus,
  ModelInfo,
  NoteDocument,
  NotesConfig,
  NotesProvider,
  NotesWorkspace,
  OtherApp,
  OtherAppConnectResult,
  OtherAppStatusResult,
  Personality,
  Plugin,
  Project,
  ProviderInfo,
  RuntimeStatus,
  ScheduleDraftResult,
  ScheduledDisclosurePolicy,
  ScheduledHealthPolicy,
  ScheduledTask,
  ScheduledTaskInput,
  TodayGoalInput,
  TodayGoalCommand,
  TodayItemCommand,
  TodaySettings,
  TodayView,
  SendMessageBody,
  Settings,
  SetupState,
  SignInState,
  ServerModels, VerifyRequest, VerifyResult,
} from "../../shared/types.ts";
import type { AccountPage, NothingNew, PageAccount, Pages, SeenOn, TaskChanged, TaskPlace, TasksPage } from "../../shared/pages.ts";
import type { NewTileInput, SavedTile, TilePatch } from "../../shared/tiles.ts";
import { currentLiveOwner } from "./live-owner.ts";
import { downloadBlob } from "./download.ts";
import { proofKey, proofMarker, removeProof, saveProof, upgradeProof } from "./browserProof.ts";

export type TailscaleSetupCode =
  | "not_installed"
  | "needs_login"
  | "https_disabled"
  | "operator_required"
  | "not_connected"
  | "cert_failed"
  | "proxy_failed";

export interface TailscaleStatusSummary {
  ready: boolean;
  origin?: string;
  hostname?: string;
  code?: TailscaleSetupCode;
  error?: string;
  actionUrl?: string;
  command?: string;
  dnsName?: string;
}

export interface PairingLinkResult {
  url: string;
  expiresInSeconds: number;
  hostname?: string;
}

export class ApiError extends Error {
  status: number;
  /** The runtime's stable reason code, when it sends one (for example "vault-locked"). */
  code?: string;
  /** Additional structured error payload returned by the runtime, if any. */
  data?: Record<string, unknown>;
  constructor(message: string, status: number, code?: string, data?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

/** True only for genuine server-confirmed authentication rejections (never client-side epoch shifts or expired challenges). */
export function isUnauthorizedError(err: unknown): err is ApiError {
  return (
    err instanceof ApiError &&
    err.status === 401 &&
    err.code !== "session-changed" &&
    err.code !== "proof-stale" &&
    err.code !== "challenge-expired" &&
    err.code !== "body-invalid"
  );
}

// ---------- The request key: mutual browser-listener authentication ----------
//
// A cookie and an origin-specific non-exportable HMAC handle are both required.
// Verify the listener before sending any signed API body.
export function clearRequestKey(): void {
  invalidateListenerProof();
  removeProof();
}

let epoch = 0;
export function invalidateListenerProof() { epoch++; }
let unauthorizedHandler: (() => void) | null = null;
export function setOnUnauthorized(handler: (() => void) | null) { unauthorizedHandler = handler; }
function notifyUnauthorized(url: string) {
  if (
    url === "/api/session" ||
    url === "/api/session/browser-storage" ||
    url === "/api/bootstrap" ||
    url === "/api/session/recover/start" ||
    url === "/api/session/recover/complete"
  ) {
    return;
  }
  unauthorizedHandler?.();
}
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", invalidateListenerProof);
  window.addEventListener("pageshow", invalidateListenerProof);
}
const textBytes = new TextEncoder();
const hex = (bytes: ArrayBuffer | Uint8Array) => Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, "0")).join("");

const STALE_PROOF_EPOCH = Symbol("stale-proof-epoch");

// WebKit sends Origin: null on same-origin POSTs under the page's no-referrer
// policy. The gate requires the exact origin. Share only that origin with the
// local API, never the page path, query or pairing fragment.
const apiTransport = {
  mode: "same-origin",
  credentials: "same-origin",
  redirect: "error",
  referrerPolicy: "strict-origin",
} as const;

async function prove(
  key: string,
  generation: number,
  target: URL,
  method: string,
  bodyDigest: string,
  signal?: AbortSignal | null,
) {
  const nonce = hex(crypto.getRandomValues(new Uint8Array(32)));
  const result = await fetch("/api/session/prove", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ nonce, version: 2 }), signal, ...apiTransport, cache: "no-store" });
  if (!result.ok) {
    let code: string | undefined;
    try {
      const errBody = (await result.json()) as { code?: unknown };
      if (typeof errBody?.code === "string") code = errBody.code;
    } catch {
      // Non-JSON error body falls through to default status mapping.
    }
    throw new ApiError(
      "The listener could not prove this session.",
      result.status,
      code ?? (result.status === 401 ? "unauthorized" : undefined),
    );
  }
  if (generation !== epoch) throw STALE_PROOF_EPOCH;
  const hmac = await proofKey(key);
  if (generation !== epoch || proofMarker() !== key) throw STALE_PROOF_EPOCH;
  if (!hmac) throw new ApiError(apiErrorText("sessionProofShifted"), 401, "missing-proof");
  // Expect a proof for the origin this page was loaded from, so one relayed from another port is refused.
  const reply: unknown = await result.json();
  if (!reply || typeof reply !== "object" || !("challenge" in reply) || typeof reply.challenge !== "string" ||
      !/^[a-f0-9]{64}$/.test(reply.challenge) || !("proofs" in reply) || !Array.isArray(reply.proofs)) {
    throw new ApiError("The listener could not prove this session.", 401, "unauthorized");
  }
  const origin = window.location.origin;
  const combined = hex(await crypto.subtle.digest("SHA-256", textBytes.encode(nonce + reply.challenge)));
  const expected = hex(await crypto.subtle.sign("HMAC", hmac, textBytes.encode(listenerProofText(combined, origin))));
  if (!reply.proofs.includes(expected)) throw new ApiError("The listener could not prove this session.", 401, "unauthorized");
  if (generation !== epoch) throw STALE_PROOF_EPOCH;
  const input = browserRequestText(reply.challenge, origin, method, target.pathname + target.search, bodyDigest);
  const mac = hex(await crypto.subtle.sign("HMAC", hmac, textBytes.encode(input)));
  return [reply.challenge, bodyDigest, mac].join(".");
}

/** Every call carrying browser authority passes through the same listener proof. */
export async function apiFetch(url: string, options: RequestInit = {}) {
  const origin = typeof window !== "undefined" ? window.location.origin : "http://localhost";
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url, origin);
  } catch {
    throw new TypeError("Expected a local API path.");
  }
  if (!url.startsWith("/") || parsedUrl.origin !== origin || !parsedUrl.pathname.startsWith("/api/")) {
    throw new TypeError("Expected a local API path.");
  }
  const normalizedTarget = parsedUrl.pathname + parsedUrl.search;
  const key = proofMarker();
  const headers = new Headers(options.headers);
  headers.delete(REQUEST_KEY_HEADER);
  try {
    const method = (options.method ?? "GET").toUpperCase();
    let effectiveBody: BodyInit | null | undefined = options.body;
    if (
      key &&
      !(
        method === "POST" &&
        (parsedUrl.pathname === "/api/session" ||
          parsedUrl.pathname === "/api/session/recover/start" ||
          parsedUrl.pathname === "/api/session/recover/complete")
      )
    ) {
      // Materialize non-repeatable bodies (FormData boundary or ReadableStream) once so the signed
      // digest matches the exact bytes sent to fetch() even across a proof-epoch retry.
      let bodyBytes: ArrayBuffer;
      if (options.body === undefined || options.body === null) {
        bodyBytes = new ArrayBuffer(0);
      } else if (
        (typeof FormData !== "undefined" && options.body instanceof FormData) ||
        (typeof ReadableStream !== "undefined" && options.body instanceof ReadableStream)
      ) {
        const materialized = new Response(options.body);
        const contentType = materialized.headers.get("content-type");
        if (contentType && !headers.has("content-type")) headers.set("content-type", contentType);
        bodyBytes = await materialized.arrayBuffer();
        effectiveBody = bodyBytes;
      } else {
        bodyBytes = await new Response(options.body).arrayBuffer();
      }
      const bodyDigest = hex(await crypto.subtle.digest("SHA-256", bodyBytes));
      const signRequest = async () => {
        let proof: string | null = null;
        for (let attempt = 0; attempt < 2; attempt++) {
          const generation = epoch;
          try {
            const candidate = await prove(key, generation, parsedUrl, method, bodyDigest, options.signal);
            if (proofMarker() !== key) throw new ApiError(apiErrorText("sessionChanged"), 0, "session-changed");
            if (epoch !== generation) continue;
            proof = candidate;
            break;
          } catch (err) {
            if (err === STALE_PROOF_EPOCH) {
              if (proofMarker() === key) continue;
              throw new ApiError(apiErrorText("sessionChanged"), 0, "session-changed");
            }
            throw err;
          }
        }
        if (!proof) {
          if (proofMarker() !== key) throw new ApiError(apiErrorText("sessionChanged"), 0, "session-changed");
          throw new ApiError(apiErrorText("sessionProofShifted"), 0, "proof-stale");
        }
        return proof;
      };

      for (let retry = 0; retry < 3; retry++) {
        headers.set(REQUEST_KEY_HEADER, await signRequest());
        const res = await fetch(normalizedTarget, { ...options, method, body: effectiveBody, headers, ...apiTransport });
        if (res.status !== 401) return res;
        // A transiently evicted or expired challenge returns `challenge-expired`: retry without
        // unpairing the browser (`F134`), and never wipe the stored request key on expiry.
        let code: string | undefined;
        try {
          const cloned = (await res.clone().json()) as { code?: unknown };
          if (typeof cloned?.code === "string") code = cloned.code;
        } catch {
          // Non-JSON 401 falls through to unauthorized handling.
        }
        if (proofMarker() !== key) throw new ApiError(apiErrorText("sessionChanged"), 0, "session-changed");
        if (code === "challenge-expired" && retry < 2) {
          continue;
        }
        if (code !== "body-invalid" && code !== "challenge-expired") {
          invalidateListenerProof();
          notifyUnauthorized(parsedUrl.pathname);
        }
        return res;
      }
    }
    const res = await fetch(normalizedTarget, { ...options, method, body: effectiveBody, headers, ...apiTransport });
    if (res.status === 401) {
      if (proofMarker() !== key) throw new ApiError(apiErrorText("sessionChanged"), 0, "session-changed");
      invalidateListenerProof();
      notifyUnauthorized(parsedUrl.pathname);
    }
    return res;
  } catch (error) {
    // Only server-confirmed 401 responses invalidate listener proofs or sign the browser out;
    // client-side aborts, offline retries, and benign epoch shifts must never log out healthy tabs.
    if (isUnauthorizedError(error)) {
      if (proofMarker() !== key) throw new ApiError(apiErrorText("sessionChanged"), 0, "session-changed");
      invalidateListenerProof();
      notifyUnauthorized(parsedUrl.pathname);
    }
    throw error;
  }
}

type ApiErrorKey = "runtimeOffline" | "requestFailed" | "exportFailed" | "sessionChanged" | "sessionProofShifted";
const DEFAULT_API_ERRORS: Record<ApiErrorKey, string> = {
  runtimeOffline: "The app isn’t responding yet. It may still be starting up.",
  requestFailed: "That did not work. Try again.",
  exportFailed: "That could not be exported. Try again.",
  sessionChanged: "Session changed.",
  sessionProofShifted: "Your browser session expired. Reload or pair again.",
};
let apiErrorText = (key: ApiErrorKey) => DEFAULT_API_ERRORS[key];
export function setApiErrorTranslator(fn: (key: ApiErrorKey) => string): void {
  apiErrorText = fn;
}

/** Sends a JSON request to `/api<path>` with consistent error handling. */
export async function apiRequest<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  let res: Response;
  try {
    res = await apiFetch(`/api${path}`, {
      method,
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
  } catch (error) {
    if (error instanceof ApiError || signal?.aborted) throw error;
    throw new ApiError(apiErrorText("runtimeOffline"), 0);
  }
  if (!res.ok) {
    const data = (await res.json().catch(() => null)) as (Record<string, unknown> & { error?: string; code?: string }) | null;
    throw new ApiError(
      typeof data?.error === "string"
        ? data.error
        : res.status >= 500
          ? apiErrorText("runtimeOffline")
          : apiErrorText("requestFailed"),
      res.status,
      typeof data?.code === "string" ? data.code : undefined,
      data ?? undefined,
    );
  }
  return (await res.json()) as T;
}

/** Asks for a file with POST (so it carries the request key and cannot be reached by a link) and saves it. */
export async function downloadFromApi(path: string, filename: string, method: "POST" | "GET" = "POST"): Promise<void> {
  const res = await apiFetch(`/api${path}`, { method });
  if (!res.ok) throw new ApiError(apiErrorText("exportFailed"), res.status);
  downloadBlob(await res.blob(), filename);
}

export type OpenBudgetReads = { connected: boolean } & Record<"readPolicy" | "investmentReadPolicy", "each" | "allow">;
export interface HealthProviderPolicyStatus extends HealthPermissionPolicy {
  connected: boolean;
}

export interface HealthPermissionsResponse {
  garmin: { id: string; title: string }[];
  oura: { id: string; title: string }[];
  policies?: Record<HealthProvider, HealthProviderPolicyStatus>;
}

export interface ReadGrantsResponse {
  connectorReads: { chatId: string; chatTitle: string; app: AppId | ChatReadPlugin; appName: string; accountLabel?: string; grantKey: string }[];
  desktopReads: { chatId: string; chatTitle: string; target: string; label?: string }[];
  desktopFullControl?: { chatId: string; chatTitle: string; destination?: string }[];
  otherAppGrants?: { chatId: string; chatTitle: string; appId: string; appName: string; accountLabel?: string; grantKey: string }[];
}

export interface ComposioDisclosurePolicyResponse {
  policy: DisclosurePolicy;
  scheduledPolicy: ScheduledDisclosurePolicy;
  connected: boolean;
  settings: Settings;
}

/** Unwrap only after a successful authenticated bootstrap. No AES key goes into browser storage. */
export async function browserStorageKey(install: string, device: string): Promise<CryptoKey> {
  const marker = proofMarker();
  const proof = marker && await proofKey(marker);
  if (!proof) throw new ApiError(apiErrorText("sessionProofShifted"), 401, "missing-proof");
  const nonce = hex(crypto.getRandomValues(new Uint8Array(32)));
  const { wrapped } = await apiRequest<{ wrapped: string }>("POST", "/session/browser-storage", { device, nonce });
  if (marker !== proofMarker()) throw new ApiError(apiErrorText("sessionChanged"), 0, "session-changed");
  const binding = textBytes.encode(browserWrapText(window.location.origin, install, device, nonce));
  const wrapping = await crypto.subtle.importKey("raw", await crypto.subtle.sign("HMAC", proof, binding), "AES-GCM", false, ["unwrapKey"]);
  const sealed = Uint8Array.from(atob(wrapped), c => c.charCodeAt(0));
  return crypto.subtle.unwrapKey("raw", sealed.subarray(12), wrapping,
    { name: "AES-GCM", iv: sealed.subarray(0, 12), additionalData: binding }, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export const api = {
  dispatchPermissions: () => apiRequest<DispatchPermissions>("GET", "/permissions/dispatch"),
  decideDispatch: (permission: DispatchPermission, action: DispatchChoice | "revoke") =>
    apiRequest<{ ok: boolean }>("POST", "/permissions/dispatch", { action, permission, liveOwner: currentLiveOwner() }),
  openSession: async (k: string) => {
    const reply = await apiRequest<{ ok: boolean; requestKey?: string }>("POST", "/session", { k });
    if (reply.requestKey) {
      invalidateListenerProof();
      await saveProof(reply.requestKey);
    }
    return { ok: reply.ok };
  },
  startSessionRecovery: () =>
    apiRequest<{ ok: boolean; recoveryId: string; code: string; expiresInSeconds: number }>("POST", "/session/recover/start", {}),
  completeSessionRecovery: async (recoveryId: string) => {
    const reply = await apiRequest<{ ok: boolean; requestKey?: string }>("POST", "/session/recover/complete", { recoveryId });
    if (reply.requestKey) {
      invalidateListenerProof();
      await saveProof(reply.requestKey);
    }
    return { ok: reply.ok };
  },
  session: () => apiRequest<{ ok: boolean }>("GET", "/session").catch(error => {
    if (isUnauthorizedError(error)) return { ok: false };
    throw error;
  }),
  eventsTicket: () => apiRequest<{ ticket: string }>("POST", "/events/ticket"),
  audioTicket: (id: string) => apiRequest<{ ticket: string }>("POST", `/artifacts/${encodeURIComponent(id)}/audio-ticket`),
  deleteArtifact: (id: string) => apiRequest<{ ok: boolean }>("DELETE", `/artifacts/${encodeURIComponent(id)}`),
  batchDeleteArtifacts: (ids: string[]) =>
    apiRequest<{ ok: boolean; deletedIds: string[]; failedIds: string[] }>("POST", "/artifacts/batch-delete", { ids }),
  searchArtifacts: (body: { query: string; scope?: string | null; limit?: number }, signal?: AbortSignal) =>
    apiRequest<ArtifactSearchResponse>("POST", "/artifacts/search", body, signal),
  logoutSession: async () => {
    try {
      return await apiRequest<{ ok: boolean }>("POST", "/session/logout");
    } finally {
      clearRequestKey();
    }
  },
  revokeOtherSessions: () => apiRequest<{ ok: boolean; revoked: number }>("POST", "/session/revoke-others"),
  tailscaleStatus: () => apiRequest<TailscaleStatusSummary>("GET", "/session/tailscale"),
  createPairingLink: (target?: "tailscale" | "local") =>
    apiRequest<PairingLinkResult>("POST", "/session/pair", target ? { target } : {}),
  bootstrap: async () => {
    const marker = proofMarker();
    const boot = await apiRequest<Bootstrap>("GET", "/bootstrap");
    if (!marker) throw new ApiError(apiErrorText("sessionProofShifted"), 401, "missing-proof");
    if (marker !== proofMarker()) throw new ApiError(apiErrorText("sessionChanged"), 0, "session-changed");
    // Remove legacy raw proof even if a damaged draft later prevents cache migration.
    await upgradeProof();
    return boot;
  },
  patchSetup: (patch: Partial<SetupState>) => apiRequest<SetupState>("PATCH", "/setup", patch),
  webPermissionLabels: (id: BuiltInConnectorId) => apiRequest<Record<string, string>>("GET", `/connections/built-in/${id}/permissions`),
  configureWebPolicy: (rule: (WebRule | { app: AppId; target: string }) & { remove: boolean }) =>
    apiRequest<Settings>("PATCH", "/connections/built-in/web_fetch/policies", rule),
  configureWebPermission: (id: BuiltInConnectorId, kind: WebPermission["kind"], allow: boolean, value?: string) =>
    apiRequest<Settings>("PATCH", `/connections/built-in/${id}/permissions`, { kind, allow, value }),
  setWebDisclosurePolicy: (id: BuiltInConnectorId, disclosurePolicy: DisclosurePolicy) =>
    apiRequest<Settings>("PATCH", `/connections/built-in/${id}/permissions`, { disclosurePolicy }),
  forgetSavedWebPermissions: () => apiRequest<Settings>("DELETE", "/connections/built-in/saved"),
  setScheduledConnector: (id: string, enabled: boolean) => apiRequest<Settings>("PATCH", "/settings/scheduled-connectors", { id, enabled }),
  /** The scheduled read choice of an app or OpenBudget. The accounts bind Always allow to what is connected now. */
  setScheduledReads: (id: string, policy: ScheduledReadChoice, accounts: Connection["accounts"] = []) => {
    const readAccounts = accounts.flatMap(a => a.status === "active" && a.composioId ? [a.composioId] : []);
    return apiRequest<Settings>("PATCH", "/settings/scheduled-connectors", { id, policy, ...(policy === "allow" && readAccounts.length ? { readAccounts } : {}) });
  },
  getOpenBudgetReads: () => apiRequest<OpenBudgetReads>("GET", "/plugins/openbudget/status"),
  getHealthPermissions: () => apiRequest<HealthPermissionsResponse>("GET", "/connections/health/permissions"),
  setHealthReadPolicy: (
    provider: HealthProvider,
    patch: { readPolicy?: HealthReadPolicy; scheduledReadPolicy?: ScheduledHealthPolicy },
  ) => apiRequest<HealthProviderPolicyStatus>("PATCH", `/connections/health/${provider}/policy`, patch),
  revokeHealthReadPolicy: (provider: HealthProvider, scope?: "chat" | "scheduled") =>
    apiRequest<HealthProviderPolicyStatus>(
      "DELETE",
      `/connections/health/${provider}/policy${scope ? `?scope=${scope}` : ""}`,
    ),
  setComposioDisclosurePolicy: (
    patch: { policy?: DisclosurePolicy; scheduledPolicy?: ScheduledDisclosurePolicy },
  ) => apiRequest<ComposioDisclosurePolicyResponse>("PATCH", "/connections/composio/policy", patch),
  revokeComposioDisclosurePolicy: (scope?: "chat" | "scheduled") =>
    apiRequest<ComposioDisclosurePolicyResponse>(
      "DELETE",
      `/connections/composio/policy${scope ? `?scope=${scope}` : ""}`,
    ),
  patchSettings: (patch: Partial<Settings>) => apiRequest<Settings>("PATCH", "/settings", patch),
  putPersonality: (p: Personality) => apiRequest<Personality>("PUT", "/personality", p),

  providers: () => apiRequest<ProviderInfo[]>("GET", "/providers"),
  verify: (providerId: string, body: VerifyRequest) => apiRequest<{ result: VerifyResult; providers: ProviderInfo[] }>("POST", `/providers/${encodeURIComponent(providerId)}/verify`, body),
  serverModels: (providerId: string, body: Omit<ServerRequest, "model">) => apiRequest<ServerModels>("POST", `/providers/${encodeURIComponent(providerId)}/server-models`, body),
  removeKey: (providerId: string) => apiRequest<{ providers: ProviderInfo[]; settings: Settings }>("DELETE", `/providers/${encodeURIComponent(providerId)}/key`),
  signInStart: (providerId: string) => apiRequest<SignInState>("POST", `/providers/${encodeURIComponent(providerId)}/signin`),
  signInStatus: (providerId: string) => apiRequest<SignInState>("GET", `/providers/${encodeURIComponent(providerId)}/signin`),
  signInAnswer: (providerId: string, promptId: string, value: string) =>
    apiRequest<SignInState>("POST", `/providers/${encodeURIComponent(providerId)}/signin/answer`, { promptId, value }),
  signInCancel: (providerId: string) => apiRequest<SignInState>("POST", `/providers/${encodeURIComponent(providerId)}/signin/cancel`),
  providerModels: (providerId: string) => apiRequest<ModelInfo[]>("GET", `/providers/${encodeURIComponent(providerId)}/models`),
  openrouterFreeModels: () => apiRequest<ModelInfo[]>("GET", "/providers/openrouter/free-models"),
  localLlmStatus: () => apiRequest<LocalLlmStatus>("GET", "/providers/local/status"),
  localLlmDownload: (modelId: string) => apiRequest<LocalLlmStatus>("POST", "/providers/local/download", { modelId }),
  localLlmCancel: (modelId: string) => apiRequest<LocalLlmStatus>("POST", "/providers/local/cancel", { modelId }),
  localLlmDelete: (modelId: string) =>
    apiRequest<{ status: LocalLlmStatus; providers: ProviderInfo[]; settings: Settings }>(
      "DELETE",
      `/providers/local/models/${encodeURIComponent(modelId)}`,
    ),

  createChat: (projectId?: string | null) => apiRequest<Chat>("POST", "/chats", { projectId }),
  getChat: (id: string, signal?: AbortSignal) => apiRequest<{ chat: Chat; messages: ChatMessage[] }>("GET", `/chats/${encodeURIComponent(id)}`, undefined, signal),
  patchChat: (id: string, patch: Partial<Pick<Chat, "title" | "projectId" | "model" | "thinkingEffort" | "pinned" | "memoryPaused">>) =>
    apiRequest<Chat>("PATCH", `/chats/${encodeURIComponent(id)}`, patch),
  deleteChat: (id: string) => apiRequest<{ ok: boolean; pluginCleanupFailed?: boolean }>("DELETE", `/chats/${encodeURIComponent(id)}`),
  batchDeleteChats: (ids: string[]) =>
    apiRequest<{ ok: boolean; deletedIds: string[]; pluginCleanupFailed?: boolean }>("POST", "/chats/batch-delete", { ids }),
  batchMoveChats: (ids: string[], projectId: string | null) =>
    apiRequest<{ chats: Chat[]; skippedIds: string[] }>("POST", "/chats/batch-move", { ids, projectId }),
  send: (id: string, body: SendMessageBody) => apiRequest<{ ok: boolean }>("POST", `/chats/${encodeURIComponent(id)}/messages`, body),
  retry: (id: string) => apiRequest<{ ok: boolean; chatId?: string }>("POST", `/chats/${encodeURIComponent(id)}/retry`),
  stop: (id: string) => apiRequest<{ ok: boolean }>("POST", `/chats/${encodeURIComponent(id)}/stop`),
  decide: (id: string, body: DecisionBody, signal?: AbortSignal) => apiRequest<{ ok: boolean }>("POST", `/chats/${encodeURIComponent(id)}/decisions`, { ...body, liveOwner: currentLiveOwner() }, signal),
  draftScheduleFromChat: (chatId: string, signal?: AbortSignal) =>
    apiRequest<ScheduleDraftResult>("POST", `/chats/${encodeURIComponent(chatId)}/schedule-draft`, {}, signal),
  /** Written from the chat, and saved only once the person approves it. */
  draftSkill: (chatId: string, signal?: AbortSignal) => apiRequest<SkillDraft>("POST", `/chats/${encodeURIComponent(chatId)}/skill-draft`, {}, signal),
  /** Brings a new skill or a new version into use. Only a press on the screen may call it. */
  saveSkill: (skill: SkillText & Partial<SkillStart> & { chatId?: string }) => apiRequest<{ skill: ShownSkill }>("POST", "/saved-skills", { ...skill, via: "click" }),
  switchSkill: (id: string, on: boolean) => apiRequest<{ skill: ShownSkill }>("POST", `/saved-skills/${encodeURIComponent(id)}/switch`, { on, via: "click" }),
  deleteSkill: (id: string) => apiRequest<{ ok: boolean }>("DELETE", `/saved-skills/${encodeURIComponent(id)}`),
  earlierSkills: (id: string) => apiRequest<{ earlier: NonNullable<SavedSkill["earlier"]> }>("GET", `/saved-skills/${encodeURIComponent(id)}/earlier`),
  exportSkill: (id: string) => apiRequest<ExportedSkill>("GET", `/saved-skills/${encodeURIComponent(id)}/export`),
  alerts: () => apiRequest<AlertsHere>("GET", "/alerts"),
  /** Where this phone gets notifications, or nothing to turn them off. */
  phoneAlerts: (push: PhonePush | null) => apiRequest<{ ok: boolean }>("POST", "/alerts/phone", { push }),
  testAlert: () => apiRequest<{ ok: boolean }>("POST", "/alerts/test"),
  /** Has the Mac app ask macOS, or open the page in System Settings. */
  orderAlerts: (order: "ask" | "settings") => apiRequest<{ ok: boolean }>("POST", `/alerts/${order}`),
  answerAlert: (id: string, how: "seen" | "held") => apiRequest<{ ok: boolean }>("POST", `/alerts/${encodeURIComponent(id)}/${how}`),
  finderMenu: () => apiRequest<{ menu: "on" | "off" | null }>("GET", "/finder-menu"),
  openFinderMenu: () => apiRequest<{ opened: boolean }>("POST", "/finder-menu"),
  /** What was sent from the file manager under this ID. It can be asked for once. */
  takeHanded: (id: string) => apiRequest<Handed>("POST", `/handed/${encodeURIComponent(id)}`),
  handedFile: async (id: string, index: number, signal?: AbortSignal) => {
    const res = await apiFetch(`/api/handed/${encodeURIComponent(id)}/${index}`, { signal });
    if (!res.ok) throw new ApiError(apiErrorText("requestFailed"), res.status);
    return res.blob();
  },
  importSkill: (file: unknown) => apiRequest<{ skill: ShownSkill }>("POST", "/saved-skills/import", { file }),

  connect: (app: AppId, opts?: { addAnother?: boolean; reinitiate?: boolean; repair?: boolean; alias?: string }) =>
    apiRequest<{ connection?: Connection; redirectUrl?: string; viaDashboard?: boolean }>("POST", `/connections/${encodeURIComponent(app)}/connect`, {
      addAnother: opts?.addAnother,
      repair: opts?.repair,
      reinitiate: opts?.reinitiate,
      alias: opts?.alias,
    }),
  connectDirect: (app: AppId, input: DirectConnectInput) =>
    apiRequest<{ connection: Connection }>("POST", `/connections/${encodeURIComponent(app)}/connect`, input),
  microsoftMailStatus: () => apiRequest<{ available: boolean }>("GET", "/connections/imap-mail/microsoft"),
  startMicrosoftMail: (input: { email: string; mailProvider: "outlook" | "microsoft365"; alias?: string }) =>
    apiRequest<{ id: string; url: string }>("POST", "/connections/imap-mail/microsoft", input),
  pollMicrosoftMail: (id: string) => apiRequest<{ status: "waiting" | "error" | "done"; connection?: Connection }>(
    "GET", `/connections/imap-mail/microsoft/${encodeURIComponent(id)}`),
  cancelMicrosoftMail: (id: string) => apiRequest("DELETE", `/connections/imap-mail/microsoft/${encodeURIComponent(id)}`),
  googleCalendarStatus: () => apiRequest<{ available: boolean }>("GET", "/connections/caldav-calendar/google"),
  startGoogleCalendar: (input: { email: string; alias?: string }) =>
    apiRequest<{ id: string; url: string }>("POST", "/connections/caldav-calendar/google", input),
  pollGoogleCalendar: (id: string) => apiRequest<{ status: "waiting" | "error" | "done"; connection?: Connection }>(
    "GET", `/connections/caldav-calendar/google/${encodeURIComponent(id)}`),
  cancelGoogleCalendar: (id: string) => apiRequest("DELETE", `/connections/caldav-calendar/google/${encodeURIComponent(id)}`),
  dropboxStatus: () => apiRequest<{ available: boolean }>("GET", "/connections/dropbox/sign-in"),
  startDropbox: (input: { alias?: string }) => apiRequest<{ id: string; url: string }>("POST", "/connections/dropbox/sign-in", input),
  pollDropbox: (id: string) => apiRequest<{ status: "waiting" | "error" | "done"; connection?: Connection }>(
    "GET", `/connections/dropbox/sign-in/${encodeURIComponent(id)}`),
  enterDropboxCode: (id: string, code: string) =>
    apiRequest<{ accepted: boolean }>("POST", `/connections/dropbox/sign-in/${encodeURIComponent(id)}/code`, { code }),
  cancelDropbox: (id: string) => apiRequest("DELETE", `/connections/dropbox/sign-in/${encodeURIComponent(id)}`),
  macCalendarStatus: () => apiRequest<{ available: boolean }>("GET", "/connections/mac-calendar/status"),
  listMacCalendars: () => apiRequest<{ calendars: MacCalendarChoice[] }>("POST", "/connections/mac-calendar/calendars", {}),
  connectMacCalendar: (input: { id: string; alias?: string }) =>
    apiRequest<{ connection: Connection; accountId: string }>("POST", "/connections/mac-calendar/connect", input),
  probeICloudDrive: () => apiRequest<ICloudDriveProbe>("GET", "/connections/icloud-drive/probe"),
  composioSignOut: () => apiRequest<{ runtime: RuntimeStatus; connections: Connection[]; settings?: Settings }>("POST", "/connections/composio/signout"),
  syncConnections: (opts?: { force?: boolean; app?: AppId; repair?: boolean }) => apiRequest<{ connections: Connection[] }>("POST", "/connections/sync", opts ?? {}),
  setAccountAlias: (app: AppId, accountId: string, alias: string) =>
    apiRequest<Connection>("PATCH", `/connections/${encodeURIComponent(app)}/accounts/${encodeURIComponent(accountId)}`, { alias }),
  removeAccount: (app: AppId, accountId: string) =>
    apiRequest<Connection>("DELETE", `/connections/${encodeURIComponent(app)}/accounts/${encodeURIComponent(accountId)}`),
  uninstallConnector: (app: AppId) => apiRequest<Connection>("DELETE", `/connections/${encodeURIComponent(app)}/installation`),
  disconnect: (app: AppId) => apiRequest<Connection>("POST", `/connections/${encodeURIComponent(app)}/disconnect`),
  setEnabled: (app: AppId, enabled: boolean) => apiRequest<Connection>("POST", `/connections/${encodeURIComponent(app)}/enabled`, { enabled }),
  setAttachmentStorage: (app: AppId, accountId: string, connectedAt: number, policy: "allow" | "ask" | "block") =>
    apiRequest<Connection>("PATCH", `/connections/${encodeURIComponent(app)}`, { attachmentStorageDecision: { accountId, connectedAt, policy } }),
  setReadPolicy: (app: AppId, readPolicy: ReadPolicy, accounts: Connection["accounts"] = []) => {
    const readAccounts = accounts.flatMap(a => a.status === "active" && a.composioId ? [a.composioId] : []);
    return apiRequest<Connection>("PATCH", `/connections/${encodeURIComponent(app)}`, {
      readPolicy,
      ...(readPolicy === "allow" && readAccounts.length ? { readAccounts } : {}),
    });
  },
  revokeAccountRead: (app: AppId, revokeAccountRead: AccountReadGrant) =>
    apiRequest<Connection>("PATCH", `/connections/${encodeURIComponent(app)}`, { revokeAccountRead }),
  setDisclosurePolicy: (app: AppId, disclosurePolicy: DisclosurePolicy) =>
    apiRequest<Connection>("PATCH", `/connections/${encodeURIComponent(app)}`, { disclosurePolicy }),
  setSensitiveChanges: (app: AppId, accountId: string, connectedAt: number, effects: SensitiveChange[], allow: boolean) =>
    apiRequest<Connection>("PATCH", `/connections/${encodeURIComponent(app)}/sensitive-changes`, { accountId, connectedAt, effects, allow }),
  setStanding: (app: AppId, grant: StandingGrant, allow: boolean) => apiRequest<Connection>("PATCH", `/connections/${encodeURIComponent(app)}`, { standingDecision: { ...grant, allow } }),
  setAccess: (app: AppId, access: AccessLevel) => apiRequest<Connection>("PATCH", `/connections/${encodeURIComponent(app)}`, { access }),
  setOtherApp: (id: string, access?: OtherApp["access"], disclosurePolicy?: DisclosurePolicy, name?: string) =>
    apiRequest<OtherApp[]>("PUT", `/other-apps/${encodeURIComponent(id)}`, {
      ...(access !== undefined ? { access } : {}),
      ...(disclosurePolicy !== undefined ? { disclosurePolicy } : {}),
      ...(name !== undefined ? { name } : {}),
    }),
  removeOtherApp: (id: string) => apiRequest<OtherApp[]>("DELETE", `/other-apps/${encodeURIComponent(id)}`),
  lookupOtherApps: (query: string) => apiRequest<ComposioAppLookupResult>("POST", "/other-apps/lookup", { query }),
  connectOtherApp: (id: string, opts?: { reinitiate?: boolean }) =>
    apiRequest<OtherAppConnectResult>("POST", `/other-apps/${encodeURIComponent(id)}/connect`, opts ?? {}),
  checkOtherAppStatus: (id: string, opts?: { readOnly?: boolean }) =>
    apiRequest<OtherAppStatusResult>("POST", `/other-apps/${encodeURIComponent(id)}/status`, opts ?? {}),
  checkOtherAppStatuses: (ids: string[], opts?: { readOnly?: boolean }) =>
    apiRequest<Record<string, OtherAppStatusResult>>("POST", "/other-apps/status", { ids, ...opts }),
  listChatGrants: () => apiRequest<ReadGrantsResponse>("GET", "/connections/chat-reads"),
  revokeChatGrant: (
    body:
      | { kind: "connector" | "other-app"; chatId: string; grantKey: string }
      | { kind: "desktop"; chatId: string; target?: string }
      | { kind: "desktop-full-control"; chatId: string },
  ) => apiRequest<{ ok: boolean }>("DELETE", "/connections/chat-reads", body),

  createMcpServer: (body: CustomMcpServerInput) => apiRequest<CustomMcpServer>("POST", "/mcp/servers", body),
  updateMcpServer: (id: string, body: Partial<CustomMcpServerInput>) => apiRequest<CustomMcpServer>("PATCH", `/mcp/servers/${encodeURIComponent(id)}`, body),
  deleteMcpServer: (id: string) => apiRequest<{ ok: boolean }>("DELETE", `/mcp/servers/${encodeURIComponent(id)}`),
  testMcpServer: (id: string) => apiRequest<McpTestResult>("POST", `/mcp/servers/${encodeURIComponent(id)}/test`),

  getPluginDetail: (id: string) => apiRequest<Plugin>("GET", `/plugins/${encodeURIComponent(id)}`),
  installPlugin: (id: string) => apiRequest<Plugin>("POST", `/plugins/${encodeURIComponent(id)}/install`),
  removePlugin: (id: string) => apiRequest<Plugin>("POST", `/plugins/${encodeURIComponent(id)}/remove`),
  downloadSemanticModel: () => apiRequest<MemorySearchStatus>("POST", "/skills/semantic-model"),

  addMemory: (body: { text: string; scope: MemoryScope; projectId?: string; kind?: MemoryKind; always?: boolean; expiresAt?: string | number | null }) =>
    apiRequest<Memory>("POST", "/memories", body),
  patchMemory: (id: string, patch: Partial<Pick<Memory, "text" | "outdated" | "kind" | "always">> & { expiresAt?: string | number | null }) =>
    apiRequest<Memory>("PATCH", `/memories/${encodeURIComponent(id)}`, patch),
  deleteMemory: (id: string) => apiRequest<{ ok: boolean }>("DELETE", `/memories/${encodeURIComponent(id)}`),
  acceptMemorySuggestion: (
    id: string,
    body?: { text?: string; scope?: MemoryScope; projectId?: string | null; kind?: MemoryKind; always?: boolean; expiresAt?: string | number | null },
  ) => apiRequest<Memory>("POST", `/memories/suggestions/${encodeURIComponent(id)}/accept`, body ?? {}),
  dismissMemorySuggestion: (id: string) => apiRequest<{ ok: boolean; removed?: boolean }>("DELETE", `/memories/suggestions/${encodeURIComponent(id)}`),
  dismissMemorySuggestions: (ids: string[]) => apiRequest<{ ok: boolean; removed: number }>("POST", "/memories/suggestions/dismiss", { ids }),
  setMemorySearch: (enabled: boolean) => apiRequest<MemorySearchStatus>("POST", "/memories/search", { enabled }),

  createProject: (body: { name: string; description?: string }) => apiRequest<Project>("POST", "/projects", body),
  patchProject: (id: string, patch: Partial<Project>) => apiRequest<Project>("PATCH", `/projects/${encodeURIComponent(id)}`, patch),
  deleteProject: (id: string) => apiRequest<{ ok: boolean }>("DELETE", `/projects/${encodeURIComponent(id)}`),

  browseFolders: (path?: string) => apiRequest<FolderListing>("GET", `/folders/browse${path ? `?path=${encodeURIComponent(path)}` : ""}`),
  addFolder: (path: string, mode: FolderGrant["mode"], writePolicy: FolderGrant["writePolicy"] = "ask") => apiRequest<FolderGrant[]>("POST", "/folders", { path, mode, writePolicy }),
  reconnectFolder: (id: string) => apiRequest<FolderGrant[]>("POST", `/folders/${encodeURIComponent(id)}/reconnect`),
  patchFolder: (id: string, patch: Partial<Pick<FolderGrant, "mode" | "writePolicy" | "scheduledPolicy">>) => apiRequest<FolderGrant[]>("PATCH", `/folders/${encodeURIComponent(id)}`, patch),
  removeFolder: (id: string) => apiRequest<FolderGrant[]>("DELETE", `/folders/${encodeURIComponent(id)}`),

  listDocks: () => apiRequest<{ docks: DockSummary[] }>("GET", "/docks"),
  createDock: (body: { name: string; projectId: string | null; chatId?: string }) => apiRequest<Dock>("POST", "/docks", body),
  readDock: (id: string) => apiRequest<Dock>("GET", `/docks/${encodeURIComponent(id)}`),
  changeDock: (id: string, body: { changes: DockChange[]; layoutRevision?: number }) => apiRequest<Dock>("PATCH", `/docks/${encodeURIComponent(id)}`, body),
  copyDock: (id: string, body: { name: string; keepLinks: boolean; projectId: string | null }) => apiRequest<Dock>("POST", `/docks/${encodeURIComponent(id)}/copy`, body),
  deleteDock: (id: string) => apiRequest<{ ok: boolean }>("DELETE", `/docks/${encodeURIComponent(id)}`),
  setDockEditing: (id: string, body: { panelId: string; windowId: string; active: boolean }) =>
    apiRequest<{ ok: boolean }>("PUT", `/docks/${encodeURIComponent(id)}/editing`, body),

  notesFingerprint: () => apiRequest<{ fingerprint: string }>("GET", "/notes/fingerprint"),
  getNotes: () => apiRequest<{ config: NotesConfig; workspace: NotesWorkspace; fingerprint: string }>("GET", "/notes"),
  readNote: (path: string) => apiRequest<NoteDocument>("GET", `/notes/file?path=${encodeURIComponent(path)}`),
  /** Refused when a note with that name is there already. */
  createNote: (path: string, content: string) =>
    apiRequest<{ note: NoteDocument; workspace: NotesWorkspace }>("PUT", "/notes/file", { path, content }),
  /** `version` is the one the edit started from. The save is refused if the note has changed since. A note that is gone has none, and is made again. */
  writeNote: (path: string, content: string, version?: string) =>
    apiRequest<{ note: NoteDocument }>("PUT", "/notes/file", { path, content, version }),
  createNoteFolder: (path: string) =>
    apiRequest<{ path: string; workspace: NotesWorkspace }>("POST", "/notes/folder", { path }),
  renameNoteEntry: (from: string, to: string) =>
    apiRequest<{ path: string; workspace: NotesWorkspace }>("POST", "/notes/rename", { from, to }),
  deleteNoteEntry: (path: string) =>
    apiRequest<{ ok: boolean; workspace: NotesWorkspace }>("DELETE", `/notes/entry?path=${encodeURIComponent(path)}`),
  saveNotesConfig: (body: { provider: NotesProvider; path?: string }) =>
    apiRequest<{
      config: NotesConfig;
      workspace: NotesWorkspace;
      settings: Settings;
      folders: FolderGrant[];
      memories: Memory[];
    }>("PUT", "/notes/config", body),

  /** What became of the steps the assistant asked this window for. */
  answerScreen: (id: string, reply: ScreenReply) => apiRequest<{ ok: true }>("POST", `/screen/${encodeURIComponent(id)}`, reply),
  today: (signal?: AbortSignal) => apiRequest<TodayView>("GET", "/today", undefined, signal),
  updateToday: (settings: TodaySettings, expectedRevision: number) =>
    apiRequest<TodayView>("PATCH", "/today/settings", { ...settings, expectedRevision }),
  checkToday: () => apiRequest<TodayView>("POST", "/today/check", {}),
  createGoal: (input: TodayGoalInput, expectedRevision: number) => apiRequest<TodayView>("POST", "/today/goals", { ...input, expectedRevision }),
  updateGoal: (id: string, command: TodayGoalCommand, expectedRevision: number, instruction?: string) =>
    apiRequest<TodayView>("POST", `/today/goals/${encodeURIComponent(id)}`, { command, instruction, expectedRevision }),
  updateTodayItem: (id: string, command: TodayItemCommand, expectedRevision: number, until?: number) =>
    apiRequest<TodayView>("POST", `/today/items/${encodeURIComponent(id)}`, { command, until, expectedRevision }),
  deleteCompletedToday: (itemIds: string[], goalIds: string[]) =>
    apiRequest<TodayView & { deletedCount: number }>("POST", "/today/completed/batch-delete", { itemIds, goalIds }),
  deleteEarlierToday: (itemIds: string[]) =>
    apiRequest<TodayView & { deletedCount: number }>("POST", "/today/earlier/batch-delete", { itemIds }),
  deleteTodayRuns: (runIds: string[]) =>
    apiRequest<TodayView & { deletedCount: number; deletedItemCount: number }>("POST", "/today/runs/batch-delete", { runIds }),
  showOnPage: <P extends AccountPage>(page: P, accounts: PageAccount[], show: boolean) => apiRequest<Pages[P]>("PUT", `/pages/${page}/accounts`, { accounts, show }),
  /** `have`: the revision the window has, so an answer without news is short. */
  refreshPage: <P extends AccountPage>(page: P, options: { force?: true; seen?: SeenOn; have?: number }) => apiRequest<Pages[P] | NothingNew>("POST", `/pages/${page}/refresh`, options),
  tasksPage: () => apiRequest<TasksPage>("GET", "/pages/tasks"),
  setPageTask: ({ id, note }: TaskPlace, status: "todo" | "doing" | "done") => apiRequest<TaskChanged>("PATCH", `/pages/tasks/${encodeURIComponent(id)}`, { note, status }),
  chooseTasksNote: (path: string) => apiRequest<TasksPage>("PUT", "/pages/tasks/note", { path }),
  createTile: (body: NewTileInput) => apiRequest<SavedTile>("POST", "/tiles", body),
  updateTile: (id: string, body: TilePatch) => apiRequest<SavedTile>("PATCH", `/tiles/${encodeURIComponent(id)}`, body),
  refreshTile: (id: string) => apiRequest<SavedTile>("POST", `/tiles/${encodeURIComponent(id)}/update`, {}),
  scheduleTile: (id: string, refresh: TileRefresh) => apiRequest<{ schedule: ScheduledTask | null }>("PUT", `/tiles/${encodeURIComponent(id)}/schedule`, { refresh }),
  deleteTile: (id: string) => apiRequest<{ ok: boolean }>("DELETE", `/tiles/${encodeURIComponent(id)}`),
  createSchedule: (body: ScheduledTaskInput) => apiRequest<ScheduledTask>("POST", "/schedules", body),
  updateSchedule: (id: string, patch: Partial<ScheduledTaskInput>) =>
    apiRequest<ScheduledTask>("PATCH", `/schedules/${encodeURIComponent(id)}`, patch),
  deleteSchedule: (id: string) => apiRequest<{ ok: boolean }>("DELETE", `/schedules/${encodeURIComponent(id)}`),
  runScheduleNow: (id: string) => apiRequest<{ task: ScheduledTask; chat: Chat }>("POST", `/schedules/${encodeURIComponent(id)}/run`),
  saveSchedulePermission: (id: string, chatId: string, permissionId: string, evidence: StopEvidence) =>
    apiRequest<{ ok: true }>("POST", `/schedules/${encodeURIComponent(id)}/permission`, { chatId, permissionId, via: "click", ...evidence }),

  autostart: () => apiRequest<AutostartStatus>("GET", "/system/autostart"),
  setAutostart: (enabled: boolean) => apiRequest<AutostartStatus>("POST", "/system/autostart", { enabled }),
  checkUpdate: () => apiRequest<UpdateCheckResult>("POST", "/system/check-update", {}),

  importData: async (file: File | Blob | ArrayBuffer): Promise<DataImportResponse> => {
    let res: Response;
    try {
      res = await apiFetch("/api/import", {
        method: "POST",
        headers: { "Content-Type": "application/zip" },
        body: file,
      });
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(apiErrorText("runtimeOffline"), 0);
    }
    if (!res.ok) {
      const data = (await res.json().catch(() => null)) as (Record<string, unknown> & { error?: string; code?: string }) | null;
      throw new ApiError(
        typeof data?.error === "string"
          ? data.error
          : res.status >= 500
            ? apiErrorText("runtimeOffline")
            : apiErrorText("requestFailed"),
        res.status,
        typeof data?.code === "string" ? data.code : undefined,
        data ?? undefined,
      );
    }
    return (await res.json()) as DataImportResponse;
  },
  reset: (forgetKeys = false) => apiRequest<Bootstrap>("POST", "/reset", { forgetKeys }),
};
