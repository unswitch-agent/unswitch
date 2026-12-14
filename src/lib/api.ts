import type { SensitiveChange } from "../../shared/sensitive-changes.ts";
import type { LocalLlmStatus } from "../../shared/local-llm.ts";
// Typed HTTP client for the local runtime API.
// Also exports `apiRequest` so frontend plugin panels can call their `/api/plugins/<id>/*` routes.

import type { WebRule } from "../../shared/web-policy.ts";
import { browserRequestText, listenerProofText, REQUEST_KEY_HEADER } from "../../shared/brand.ts";
import type {
  AccessLevel,
  DisclosurePolicy,
  ReadPolicy,
  StandingGrant,
  AppId,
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
  VerifyResult,
} from "../../shared/types.ts";
import { downloadBlob } from "./download.ts";
import { REQUEST_KEY_STORAGE } from "./storage.ts";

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
// The session cookie alone does not open the API. When this page pairs it is handed a request key,
// which it keeps in localStorage. Before each API request, the browser asks `/api/session/prove`
// to prove the listener serves this origin, then signs a one-use challenge + method + target +
// body digest header. Only a page on this exact origin holds the key in localStorage.

// REQUEST_KEY_HEADER comes from @shared/brand (shared with server/security/gate.ts).

let memoryRequestKey: string | null = null;
let usingMemoryRequestKey = false;

function readRequestKey(): string | null {
  if (usingMemoryRequestKey) return memoryRequestKey;
  try {
    return window.localStorage.getItem(REQUEST_KEY_STORAGE);
  } catch {
    return memoryRequestKey;
  }
}

function storeRequestKey(key: string | null): void {
  invalidateListenerProof();
  memoryRequestKey = key;
  try {
    if (key) window.localStorage.setItem(REQUEST_KEY_STORAGE, key);
    else window.localStorage.removeItem(REQUEST_KEY_STORAGE);
    usingMemoryRequestKey = false;
  } catch {
    // Storage unavailable (private mode or quota blocked): keep the key in memory for this tab.
    usingMemoryRequestKey = key !== null;
  }
}

export function clearRequestKey(): void {
  storeRequestKey(null);
}

let epoch = 0;
export function invalidateListenerProof() { epoch++; }
let unauthorizedHandler: (() => void) | null = null;
export function setOnUnauthorized(handler: (() => void) | null) { unauthorizedHandler = handler; }
function notifyUnauthorized(url: string) {
  if (
    url === "/api/session" ||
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
    body: JSON.stringify({ nonce, version: 2 }), signal, credentials: "same-origin", mode: "same-origin", redirect: "error", cache: "no-store" });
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
  const hash = hex(await crypto.subtle.digest("SHA-256", textBytes.encode(key)));
  const hmac = await crypto.subtle.importKey("raw", textBytes.encode(hash), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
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
  const key = readRequestKey();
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
            if (readRequestKey() !== key) throw new ApiError(apiErrorText("sessionChanged"), 0, "session-changed");
            if (epoch !== generation) continue;
            proof = candidate;
            break;
          } catch (err) {
            if (err === STALE_PROOF_EPOCH) {
              if (readRequestKey() === key) continue;
              throw new ApiError(apiErrorText("sessionChanged"), 0, "session-changed");
            }
            throw err;
          }
        }
        if (!proof) {
          if (readRequestKey() !== key) throw new ApiError(apiErrorText("sessionChanged"), 0, "session-changed");
          throw new ApiError(apiErrorText("sessionProofShifted"), 0, "proof-stale");
        }
        return proof;
      };

      for (let retry = 0; retry < 3; retry++) {
        headers.set(REQUEST_KEY_HEADER, await signRequest());
        const res = await fetch(normalizedTarget, { ...options, method, body: effectiveBody, headers, mode: "same-origin", credentials: "same-origin", redirect: "error" });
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
        if (code === "challenge-expired" && retry < 2 && readRequestKey() === key) {
          continue;
        }
        if (code !== "body-invalid" && code !== "challenge-expired") {
          invalidateListenerProof();
          notifyUnauthorized(parsedUrl.pathname);
        }
        return res;
      }
    }
    const res = await fetch(normalizedTarget, { ...options, method, body: effectiveBody, headers, mode: "same-origin", credentials: "same-origin", redirect: "error" });
    if (res.status === 401) {
      invalidateListenerProof();
      notifyUnauthorized(parsedUrl.pathname);
    }
    return res;
  } catch (error) {
    // Only server-confirmed 401 responses invalidate listener proofs or sign the browser out;
    // client-side aborts, offline retries, and benign epoch shifts must never log out healthy tabs.
    if (isUnauthorizedError(error)) {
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

export interface HealthProviderPolicyStatus extends HealthPermissionPolicy {
  connected: boolean;
}

export interface HealthPermissionsResponse {
  garmin: { id: string; title: string }[];
  oura: { id: string; title: string }[];
  policies?: Record<HealthProvider, HealthProviderPolicyStatus>;
}

export interface ReadGrantsResponse {
  connectorReads: { chatId: string; chatTitle: string; app: AppId | "telegram" | "signal"; appName: string; accountLabel?: string; grantKey: string }[];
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

export const api = {
  openSession: async (k: string) => {
    const reply = await apiRequest<{ ok: boolean; requestKey?: string }>("POST", "/session", { k });
    if (reply.requestKey) storeRequestKey(reply.requestKey);
    return { ok: reply.ok };
  },
  startSessionRecovery: () =>
    apiRequest<{ ok: boolean; recoveryId: string; code: string; expiresInSeconds: number }>("POST", "/session/recover/start", {}),
  completeSessionRecovery: async (recoveryId: string) => {
    const reply = await apiRequest<{ ok: boolean; requestKey?: string }>("POST", "/session/recover/complete", { recoveryId });
    if (reply.requestKey) storeRequestKey(reply.requestKey);
    return { ok: reply.ok };
  },
  session: () => apiRequest<{ ok: boolean }>("GET", "/session").catch(error => {
    if (isUnauthorizedError(error)) return { ok: false };
    throw error;
  }),
  eventsTicket: () => apiRequest<{ ticket: string }>("POST", "/events/ticket"),
  audioTicket: (id: string) => apiRequest<{ ticket: string }>("POST", `/artifacts/${encodeURIComponent(id)}/audio-ticket`),
  deleteArtifact: (id: string) => apiRequest<{ ok: boolean }>("DELETE", `/artifacts/${encodeURIComponent(id)}`),
  logoutSession: async () => {
    try {
      return await apiRequest<{ ok: boolean }>("POST", "/session/logout");
    } finally {
      storeRequestKey(null);
    }
  },
  revokeOtherSessions: () => apiRequest<{ ok: boolean; revoked: number }>("POST", "/session/revoke-others"),
  tailscaleStatus: () => apiRequest<TailscaleStatusSummary>("GET", "/session/tailscale"),
  createPairingLink: (target?: "tailscale" | "local") =>
    apiRequest<PairingLinkResult>("POST", "/session/pair", target ? { target } : {}),
  bootstrap: () => apiRequest<Bootstrap>("GET", "/bootstrap"),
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
  verify: (providerId: string, body: { key?: string; modelId?: string }) =>
    apiRequest<{ result: VerifyResult; providers: ProviderInfo[] }>("POST", `/providers/${encodeURIComponent(providerId)}/verify`, body),
  removeKey: (providerId: string) => apiRequest<{ providers: ProviderInfo[]; settings: Settings }>("DELETE", `/providers/${encodeURIComponent(providerId)}/key`),
  signInStart: (providerId: string) => apiRequest<SignInState>("POST", `/providers/${encodeURIComponent(providerId)}/signin`),
  signInStatus: (providerId: string) => apiRequest<SignInState>("GET", `/providers/${encodeURIComponent(providerId)}/signin`),
  signInAnswer: (providerId: string, promptId: string, value: string) =>
    apiRequest<SignInState>("POST", `/providers/${encodeURIComponent(providerId)}/signin/answer`, { promptId, value }),
  signInCancel: (providerId: string) => apiRequest<SignInState>("POST", `/providers/${encodeURIComponent(providerId)}/signin/cancel`),
  providerModels: (providerId: string) => apiRequest<ModelInfo[]>("GET", `/providers/${encodeURIComponent(providerId)}/models`),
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
  send: (id: string, body: SendMessageBody) => apiRequest<{ ok: boolean }>("POST", `/chats/${encodeURIComponent(id)}/messages`, body),
  retry: (id: string) => apiRequest<{ ok: boolean }>("POST", `/chats/${encodeURIComponent(id)}/retry`),
  stop: (id: string) => apiRequest<{ ok: boolean }>("POST", `/chats/${encodeURIComponent(id)}/stop`),
  decide: (id: string, body: DecisionBody, signal?: AbortSignal) => apiRequest<{ ok: boolean }>("POST", `/chats/${encodeURIComponent(id)}/decisions`, body, signal),
  draftScheduleFromChat: (chatId: string, signal?: AbortSignal) =>
    apiRequest<ScheduleDraftResult>("POST", `/chats/${encodeURIComponent(chatId)}/schedule-draft`, {}, signal),

  connect: (app: AppId, opts?: { addAnother?: boolean; reinitiate?: boolean; repair?: boolean; alias?: string }) =>
    apiRequest<{ connection?: Connection; redirectUrl?: string; viaDashboard?: boolean }>("POST", `/connections/${encodeURIComponent(app)}/connect`, {
      addAnother: opts?.addAnother,
      repair: opts?.repair,
      reinitiate: opts?.reinitiate,
      alias: opts?.alias,
    }),
  connectDirect: (app: AppId, input: DirectConnectInput) =>
    apiRequest<{ connection: Connection }>("POST", `/connections/${encodeURIComponent(app)}/connect`, input),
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
  setReadPolicy: (app: AppId, readPolicy: ReadPolicy) => apiRequest<Connection>("PATCH", `/connections/${encodeURIComponent(app)}`, { readPolicy }),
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
  clearMemorySuggestions: (filter?: { scope?: MemoryScope; projectId?: string }) => {
    const params = new URLSearchParams();
    if (filter?.scope) params.set("scope", filter.scope);
    if (filter?.projectId) params.set("projectId", filter.projectId);
    const qs = params.toString();
    return apiRequest<{ ok: boolean; removed: number }>("DELETE", `/memories/suggestions${qs ? `?${qs}` : ""}`);
  },
  setMemorySearch: (enabled: boolean) => apiRequest<MemorySearchStatus>("POST", "/memories/search", { enabled }),

  createProject: (body: { name: string; description?: string }) => apiRequest<Project>("POST", "/projects", body),
  patchProject: (id: string, patch: Partial<Project>) => apiRequest<Project>("PATCH", `/projects/${encodeURIComponent(id)}`, patch),
  deleteProject: (id: string) => apiRequest<{ ok: boolean }>("DELETE", `/projects/${encodeURIComponent(id)}`),

  browseFolders: (path?: string) => apiRequest<FolderListing>("GET", `/folders/browse${path ? `?path=${encodeURIComponent(path)}` : ""}`),
  addFolder: (path: string, mode: FolderGrant["mode"], writePolicy: FolderGrant["writePolicy"] = "ask") => apiRequest<FolderGrant[]>("POST", "/folders", { path, mode, writePolicy }),
  patchFolder: (id: string, patch: Partial<Pick<FolderGrant, "mode" | "writePolicy" | "scheduledPolicy">>) => apiRequest<FolderGrant[]>("PATCH", `/folders/${encodeURIComponent(id)}`, patch),
  removeFolder: (id: string) => apiRequest<FolderGrant[]>("DELETE", `/folders/${encodeURIComponent(id)}`),

  getNotes: () => apiRequest<{ config: NotesConfig; workspace: NotesWorkspace }>("GET", "/notes"),
  readNote: (path: string) => apiRequest<NoteDocument>("GET", `/notes/file?path=${encodeURIComponent(path)}`),
  writeNote: (path: string, content: string) =>
    apiRequest<{ note: NoteDocument; workspace: NotesWorkspace }>("PUT", "/notes/file", { path, content }),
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

  today: (signal?: AbortSignal) => apiRequest<TodayView>("GET", "/today", undefined, signal),
  updateToday: (settings: TodaySettings, expectedRevision: number) =>
    apiRequest<TodayView>("PATCH", "/today/settings", { ...settings, expectedRevision }),
  checkToday: () => apiRequest<TodayView>("POST", "/today/check", {}),
  createGoal: (input: TodayGoalInput, expectedRevision: number) => apiRequest<TodayView>("POST", "/today/goals", { ...input, expectedRevision }),
  updateGoal: (id: string, command: TodayGoalCommand, expectedRevision: number, instruction?: string) =>
    apiRequest<TodayView>("POST", `/today/goals/${encodeURIComponent(id)}`, { command, instruction, expectedRevision }),
  updateTodayItem: (id: string, command: TodayItemCommand, expectedRevision: number, until?: number) =>
    apiRequest<TodayView>("POST", `/today/items/${encodeURIComponent(id)}`, { command, until, expectedRevision }),
  createSchedule: (body: ScheduledTaskInput) => apiRequest<ScheduledTask>("POST", "/schedules", body),
  updateSchedule: (id: string, patch: Partial<ScheduledTaskInput>) =>
    apiRequest<ScheduledTask>("PATCH", `/schedules/${encodeURIComponent(id)}`, patch),
  deleteSchedule: (id: string) => apiRequest<{ ok: boolean }>("DELETE", `/schedules/${encodeURIComponent(id)}`),
  runScheduleNow: (id: string) =>
    apiRequest<{ task: ScheduledTask; chat: Chat }>("POST", `/schedules/${encodeURIComponent(id)}/run`),

  autostart: () => apiRequest<AutostartStatus>("GET", "/system/autostart"),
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
