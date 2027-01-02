// Helpers for capturing, enriching, classifying, and retrying mid-stream provider errors
// using strictly bounded, allowlisted diagnostic fields (`S7`, `DD3`).

import { isRecord } from "../../shared/record.ts";
import { abortableDelay as sharedAbortableDelay } from "../core/delay.ts";
import { containsAuthHeaderSecret, containsJwtSecret, KNOWN_SECRET_LOG_RE } from "../security/secret-patterns.ts";
import { classifyFailure } from "./failure-classification.ts";
import { localRefusal } from "./local-refusals.ts";

export type StreamErrorReasonCategory =
  | "not_configured"
  | "zdr"
  | "billing"
  | "auth"
  | "permission"
  | "not_found"
  | "context_length"
  | "content_filter"
  | "malformed_tool"
  | "vision_unsupported"
  | "local_unavailable"
  | "context_changed"
  | "local_refusal"
  | "turn_limit"
  | "tool_errors"
  | "agent_sandbox"
  | "invalid_request"
  | "oauth_refresh_network"
  | "network"
  | "aborted"
  | "upstream_error";

export interface SafeStreamDiagnostics {
  upstreamProvider?: string;
  routedModel?: string;
  responseId?: string;
  finishReason?: string;
  nativeFinishReason?: string;
  errorCode?: string;
  errorType?: string;
  truncatedStream?: boolean;
  providerStoppedError?: boolean;
  reasonCategory?: StreamErrorReasonCategory;
}

export interface ParsedStreamError extends SafeStreamDiagnostics {
  truncatedStream: boolean;
  providerStoppedError: boolean;
}

const VALID_PROVIDER_RE = /^[A-Za-z0-9][A-Za-z0-9 ._:/-]{0,63}$/;
const VALID_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/@-]{0,127}$/;
const VALID_TRACE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const VALID_CODE_RE = /^[A-Za-z0-9_.:-]{1,48}$/;
const VALID_IDENTIFIER_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

const VALID_REASON_CATEGORIES = new Set<StreamErrorReasonCategory>([
  "not_configured",
  "zdr",
  "billing",
  "auth",
  "permission",
  "not_found",
  "context_length",
  "content_filter",
  "malformed_tool",
  "vision_unsupported",
  "local_unavailable",
  "context_changed",
  "local_refusal",
  "turn_limit",
  "tool_errors",
  "agent_sandbox",
  "invalid_request",
  "oauth_refresh_network",
  "network",
  "aborted",
  "upstream_error",
]);

function cleanText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.replace(/\s+/g, " ").trim();
  return trimmed || undefined;
}

function looksLikeSecretToken(text: string): boolean {
  KNOWN_SECRET_LOG_RE.lastIndex = 0;
  return (
    KNOWN_SECRET_LOG_RE.test(text) ||
    containsAuthHeaderSecret(text) ||
    containsJwtSecret(text) ||
    /\b(?:Bearer|Basic|sk-proj-|sk-ant-)\b/i.test(text)
  );
}

function sanitizeIdentifier(value: unknown, pattern: RegExp, maxLen: number): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const normalized = String(value).replace(/\s+/g, " ").trim();
  if (!normalized || normalized.length > maxLen) return undefined;
  if (!pattern.test(normalized)) return undefined;
  if (looksLikeSecretToken(normalized)) return undefined;
  return normalized;
}

export const CONTENT_FILTER_NATIVE_RE =
  /^(?:SAFETY|PROHIBITED_CONTENT|BLOCKLIST|SPII|RECITATION|IMAGE_SAFETY|IMAGE_PROHIBITED_CONTENT|IMAGE_RECITATION|CONTENT_FILTER|MODERATION)$/i;
export const MALFORMED_TOOL_NATIVE_RE =
  /^(?:MALFORMED_FUNCTION_CALL|UNEXPECTED_TOOL_CALL|MALFORMED_RESPONSE)$/i;

export function isContentFilterNativeReason(nativeReason: string | undefined): boolean {
  return Boolean(nativeReason && CONTENT_FILTER_NATIVE_RE.test(nativeReason.trim()));
}

export function isMalformedToolNativeReason(nativeReason: string | undefined): boolean {
  return Boolean(nativeReason && MALFORMED_TOOL_NATIVE_RE.test(nativeReason.trim()));
}

/** Preserve legacy bare codes. Only accept arbitrary 5xx values when they're labeled as HTTP statuses. */
function httpStatusFromText(raw: string): string | undefined {
  return raw.match(/\bHTTP(?: status(?: code)?)?[: ]+([45]\d\d)\b/i)?.[1] ??
    raw.match(/(?<![:./-])\b(400|401|402|403|404|408|413|422|429|500|502|503|504|520|522|524|529)\b(?!-|\.\d|\s+tokens?\b)/i)?.[1];
}

/** Pi appends the underlying fetch cause to the SDK's generic connection or timeout message. */
function transportErrorType(raw: string): string | undefined {
  const cause = raw.replace(/^(?:Connection error|Request timed out)\.?:\s*/i, "").replace(/^fetch failed:\s*/i, "");
  if (cause === "Provider request exceeds its size limit.") return "request_too_large";
  if (cause === "The HTTP gateway is busy. Try again shortly.") return "http_gateway_busy";
  if (cause === "The TLS connection could not be established.") return "tls_setup_failed";
  // Worker exit codes are local process outcomes, never HTTP statuses.
  if (
    cause === "The isolated HTTP transfer did not complete." ||
    /^HTTP worker did not finish \((?:\d+|signal|SIG[A-Z]+)\)\.$/.test(cause)
  ) {
    return "http_worker_interrupted";
  }
  if (/^The isolated HTTP worker stopped before sending headers \((?:\d+|signal|SIG[A-Z]+)\)\.$/.test(cause)) {
    return "http_worker_before_headers";
  }
  if (/^The upstream server closed the connection before sending headers \((?:34|35|37)\)\.$/.test(cause)) {
    return "peer_closed_before_headers";
  }
  if (/^Could not resolve host "[^"\r\n]+"\.$/.test(cause) || /^(?:getaddrinfo )?(?:ENOTFOUND|EAI_AGAIN)\b/i.test(cause)) {
    return "dns_lookup_failed";
  }
  if (/^(?:connect )?ECONNREFUSED\b/i.test(cause)) return "connection_refused";
  if (/^(?:connect )?E(?:HOSTUNREACH|NETUNREACH|HOSTDOWN)\b/i.test(cause)) return "host_unreachable";
  if (/^(?:(?:connect|read|write) )?(?:ECONNRESET|EPIPE|ERR_SOCKET_CLOSED)\b|^socket hang up$/i.test(cause)) {
    return "connection_reset";
  }
  if (cause === "The HTTP response timed out." || /^UND_ERR_(?:HEADERS|BODY)_TIMEOUT\b/.test(cause)) return "response_timeout";
  if (
    /^The HTTP (?:connection|transfer) timed out\.$/.test(cause) ||
    /^(?:(?:connect|read|write) )?(?:ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT)\b/i.test(cause) ||
    /^(?:(?:request|connection|operation) timed out|the operation was aborted due to timeout)\b/i.test(cause)
  ) {
    return "connection_timeout";
  }
  return undefined;
}

const LOCAL_UNAVAILABLE_TYPES = new Set([
  "server_exited",
  "binary_unavailable",
  "binary_verification_failed",
  "weights_unavailable",
  "startup_timeout",
  "server_unreachable",
  "service_shutting_down",
  "local_sandbox_unsupported",
]);

function classifyReasonFromSignals(signals: {
  rawText?: string;
  code?: string;
  errorType?: string;
  finishReason?: string;
  nativeFinishReason?: string;
  truncatedStream?: boolean;
  providerStoppedError?: boolean;
}): StreamErrorReasonCategory | undefined {
  const finishLower = signals.finishReason?.toLowerCase();
  const typeLower = signals.errorType?.toLowerCase();
  const serverError = /^5\d\d$/.test(signals.code ?? "");
  const combined = [signals.rawText, signals.code, signals.errorType].filter(Boolean).join(" ");
  const combinedLower = combined.toLowerCase();

  // Model requests and OAuth token exchanges have different failure contracts. In particular,
  // OpenRouter accepts the key on a 403, even when the error mentions the API key or credentials.
  if (signals.code === "401") return "auth";
  if (signals.code === "402" || signals.code === "429") return "billing";
  if (/\bnot configured\b/i.test(combinedLower)) return "not_configured";
  if (/no endpoints found matching your data policy|no route candidates match the requested provider filters|zero data retention|\bzdr\b/i.test(combinedLower)) {
    return "zdr";
  }
  if (
    finishLower === "content_filter" ||
    isContentFilterNativeReason(signals.nativeFinishReason) ||
    typeLower === "moderation" ||
    typeLower === "content_filter" ||
    /\bcontent[_ ]filter\b|\bmoderation\b|content blocked|\bcontent_policy_violation\b/i.test(combinedLower) ||
    (signals.code === "403" && /\brefusal\b|prompt injection/i.test(combinedLower))
  ) {
    return "content_filter";
  }
  if (isMalformedToolNativeReason(signals.nativeFinishReason)) {
    return "malformed_tool";
  }
  if (signals.code === "403") {
    return /budget|key[_ ]limit|quota|credit|billing|usage limit/.test(combinedLower) ? "billing" : "permission";
  }
  if (
    typeLower === "exceed_context_size_error" ||
    /exceed_context_size_error|exceeds the available context size|context_length_exceeded|maximum context length|too many tokens|prompt is too long|input is too long|\b413\b/i.test(
      combinedLower,
    )
  ) {
    return "context_length";
  }
  if (
    /\b(?:image|images|vision|multimodal|media_type|image_url|input_image)\b/i.test(combinedLower) &&
    /\b(?:not support|unsupported|cannot|invalid|reject|does not accept|no endpoints)\b/i.test(combinedLower)
  ) {
    return "vision_unsupported";
  }
  if (
    (typeLower && LOCAL_UNAVAILABLE_TYPES.has(typeLower)) ||
    /local (?:llm|inference) (?:binary|service|server|sandboxed)|local model weights|llama-server|timed out waiting for the local llm/i.test(
      combinedLower,
    )
  ) {
    return "local_unavailable";
  }
  if (
    /the context changed\. the transfer to the model was stopped|o contexto mudou\. o envio ao modelo foi interrompido|the model or sharing permissions changed|the conversation changed during this action|this provider authorization has expired|the provider sign-in changed/i.test(
      combinedLower,
    )
  ) {
    return "context_changed";
  }
  if (/this turn reached the maximum number of model steps/i.test(combinedLower)) return "turn_limit";
  if (/this turn stopped after too many (?:consecutive tool errors|invalid tool calls)/i.test(combinedLower)) return "tool_errors";
  if (
    /the agent sandbox closed|the agent sandbox stopped responding|the agent sent an invalid turn request|the agent turn worker failed|the linux guest failed to boot|the guest worker is unavailable|the trusted qemu binary is unavailable|gondolin runtime is unavailable|vault broker is not connected|lost connection to the vault broker/i.test(
      combinedLower,
    )
  ) {
    return "agent_sandbox";
  }
  if (/\b(?:invalid_grant|invalid_client|unauthorized_client)\b/.test(combinedLower) && !serverError) return "auth";
  if (
    /quota|credit|billing|insufficient funds|rate.?limit|usage limit/i.test(combinedLower) ||
    (!serverError && /overloaded/i.test(combinedLower))
  ) {
    return "billing";
  }
  if (/permission|forbidden|not allowed/i.test(combinedLower)) {
    return "permission";
  }
  if (/\b404\b|(?:\b|_)not.?found\b|does not exist|unknown model/i.test(combinedLower)) {
    return "not_found";
  }
  const networkFailure = /\b(?:enotfound|eai_again|econn(?:refused|reset)?|etimedout)\b|fetch failed|network|timeout|timed out|socket|connection error/i.test(combinedLower);
  if (/oauth refresh failed/i.test(combinedLower) && (networkFailure || classifyFailure(combined) === "unreachable")) {
    return "oauth_refresh_network";
  }
  // A gateway can report its own connection timeout or network failure in the error body.
  if (signals.code === "408" || finishLower === "network_error" || (!serverError && networkFailure)) {
    return "network";
  }
  // A mention of a credential alone is common in quota, policy and local vault errors.
  if (!serverError && (
    typeLower === "authentication" ||
    /\b(?:invalid|incorrect|missing|expired|revoked)[_ ](?:api[_ ]?key|credentials?|token)\b/.test(combinedLower) ||
    /\b(?:api[_ ]?key|credentials?|token|session|sign-in)[_ ](?:(?:is|are|has) )?(?:invalid|not valid|expired|revoked)\b/.test(combinedLower) ||
    /\bunauthori[sz]ed\b|authentication[_ ](?:error|failed)|failed to authenticate|no auth credentials|not (?:logged|signed) in/.test(combinedLower)
  )) return "auth";
  if (/aborted|cancelled|canceled/i.test(combinedLower) && !finishLower && !signals.truncatedStream && !signals.providerStoppedError) {
    return "aborted";
  }
  if (
    typeLower === "invalid_request" ||
    typeLower === "invalid_request_error" ||
    /\b(?:400|422)\b|invalid_request|jinja exception|bad request/i.test(combinedLower)
  ) {
    return "invalid_request";
  }
  if (
    finishLower === "error" ||
    signals.providerStoppedError ||
    signals.truncatedStream ||
    typeLower === "provider_unavailable" ||
    serverError
  ) {
    return "upstream_error";
  }
  return undefined;
}

function inspectChunkError(err: unknown, diagnostics: SafeStreamDiagnostics): void {
  if (typeof err === "string") {
    const rawText = cleanText(err);
    if (!rawText) return;
    if (!diagnostics.errorCode) {
      const status = httpStatusFromText(rawText);
      if (status) diagnostics.errorCode = status;
    }
    const category = classifyReasonFromSignals({
      rawText,
      code: diagnostics.errorCode,
      errorType: diagnostics.errorType,
      finishReason: diagnostics.finishReason,
      nativeFinishReason: diagnostics.nativeFinishReason,
    });
    if (category) diagnostics.reasonCategory = category;
    return;
  }
  if (!isRecord(err)) return;

  const meta = isRecord(err.metadata) ? err.metadata : undefined;
  const metaProvider = sanitizeIdentifier(meta?.provider_name, VALID_PROVIDER_RE, 64);
  if (metaProvider && !diagnostics.upstreamProvider) {
    diagnostics.upstreamProvider = metaProvider;
  }

  const code = sanitizeIdentifier(
    typeof err.code === "number" || typeof err.code === "string" ? err.code : undefined,
    VALID_CODE_RE,
    48,
  );
  if (code) diagnostics.errorCode = code;

  const errorType = sanitizeIdentifier(meta?.error_type ?? err.type, VALID_IDENTIFIER_RE, 64);
  if (errorType) diagnostics.errorType = errorType;

  // Inspect raw prose / metadata transiently to infer bounded code & category, then discard immediately.
  const rawMessage = cleanText(err.message);
  const rawMeta = cleanText(meta?.raw);
  const transientRaw = [rawMessage, rawMeta].filter(Boolean).join(" ");
  if (!diagnostics.errorCode && transientRaw) {
    const status = httpStatusFromText(transientRaw);
    if (status) diagnostics.errorCode = status;
  }
  const category = classifyReasonFromSignals({
    rawText: transientRaw,
    code: diagnostics.errorCode,
    errorType: diagnostics.errorType,
    finishReason: diagnostics.finishReason,
    nativeFinishReason: diagnostics.nativeFinishReason,
  });
  if (category) diagnostics.reasonCategory = category;
}

/** Keep the HTTP status separate from in-stream error codes. Never retain headers or raw prose. */
export function createStreamDiagnosticsCollector(): {
  diagnostics: SafeStreamDiagnostics;
  readonly responseStatus: number | undefined;
  onResponse: (response: { status: number }) => void;
  onProviderStreamEvent: (chunk: unknown) => void;
} {
  const diagnostics: SafeStreamDiagnostics = {};
  let responseStatus: number | undefined;
  const onResponse = ({ status }: { status: number }) => {
    // Pi reports each HTTP attempt, including a successful retry before the first SSE event.
    responseStatus = status;
    if (Number.isInteger(status) && status >= 400 && status < 600) diagnostics.errorCode = String(status);
    else delete diagnostics.errorCode;
  };
  const onProviderStreamEvent = (chunk: unknown) => {
    if (!isRecord(chunk)) return;

    const provider = sanitizeIdentifier(chunk.provider, VALID_PROVIDER_RE, 64);
    if (provider) diagnostics.upstreamProvider = provider;

    const model = sanitizeIdentifier(chunk.model, VALID_MODEL_RE, 128);
    if (model) diagnostics.routedModel = model;

    const id = sanitizeIdentifier(chunk.id, VALID_TRACE_ID_RE, 128);
    if (id) diagnostics.responseId = id;

    if (chunk.error !== undefined) {
      inspectChunkError(chunk.error, diagnostics);
    }

    const choices = Array.isArray(chunk.choices) ? chunk.choices : undefined;
    const choice = choices && isRecord(choices[0]) ? choices[0] : undefined;
    if (!choice) return;

    const finishReason = sanitizeIdentifier(choice.finish_reason, VALID_IDENTIFIER_RE, 64);
    if (finishReason) diagnostics.finishReason = finishReason;

    const nativeFinishReason = sanitizeIdentifier(choice.native_finish_reason, VALID_IDENTIFIER_RE, 64);
    if (nativeFinishReason) diagnostics.nativeFinishReason = nativeFinishReason;

    if (choice.error !== undefined) {
      inspectChunkError(choice.error, diagnostics);
    } else if (!diagnostics.reasonCategory && (finishReason || nativeFinishReason)) {
      const category = classifyReasonFromSignals({
        finishReason: diagnostics.finishReason,
        nativeFinishReason: diagnostics.nativeFinishReason,
        code: diagnostics.errorCode,
        errorType: diagnostics.errorType,
      });
      if (category) diagnostics.reasonCategory = category;
    }
  };
  return { diagnostics, get responseStatus() { return responseStatus; }, onResponse, onProviderStreamEvent };
}

/** Parses only allowlisted safe diagnostic fields and classification out of a raw or formatted error string. */
export function parseStreamErrorDiagnostics(raw: string, observedCode?: string): ParsedStreamError {
  const status = observedCode && /^[45]\d\d$/.test(observedCode) ? observedCode : undefined;
  const refusal = status ? undefined : localRefusal(raw);
  if (refusal) {
    const reasonCategory = refusal === "permission_changed" ? "context_changed" : "local_refusal";
    return { errorType: refusal, reasonCategory, truncatedStream: false, providerStoppedError: false };
  }
  const transport = status ? undefined : transportErrorType(raw);
  if (transport) {
    const reasonCategory = transport === "request_too_large" ? "context_length" : "network";
    return { errorType: transport, reasonCategory, truncatedStream: false, providerStoppedError: false };
  }
  if (raw === "Error reading response: malformed server-sent event JSON.") {
    return { errorType: "malformed_stream", reasonCategory: "upstream_error", truncatedStream: false, providerStoppedError: false };
  }
  const finishReason = sanitizeIdentifier(
    raw.match(/\bProvider finish_reason:\s*([A-Za-z0-9_.:-]+)/i)?.[1],
    VALID_IDENTIFIER_RE,
    64,
  );
  const truncatedStream = /\bStream ended without finish_reason\b/i.test(raw);
  const providerStoppedError =
    /\bProvider stopped with:\s*error\b/i.test(raw) ||
    /\bProvider returned an error stop reason\b/i.test(raw);
  const nativeFinishReason = sanitizeIdentifier(
    raw.match(/\bnative_finish_reason:\s*([A-Za-z0-9_.:-]+)/i)?.[1],
    VALID_IDENTIFIER_RE,
    64,
  );
  const upstreamProvider = sanitizeIdentifier(
    raw.match(/\bupstream:\s*([^,)\n]+)/i)?.[1],
    VALID_PROVIDER_RE,
    64,
  );
  const routedModel = sanitizeIdentifier(
    raw.match(/\brouted_model:\s*([^,)\n]+)/i)?.[1],
    VALID_MODEL_RE,
    128,
  );
  const responseId = sanitizeIdentifier(
    raw.match(/\bref:\s*([A-Za-z0-9_.:-]+)/i)?.[1],
    VALID_TRACE_ID_RE,
    128,
  );
  const errorType = sanitizeIdentifier(
    raw.match(/\berror_type:\s*([A-Za-z0-9_.:-]+)/i)?.[1] ??
      raw.match(/"type"\s*:\s*"([A-Za-z0-9_.:-]{1,64})"/)?.[1],
    VALID_IDENTIFIER_RE,
    64,
  );
  const explicitCode = status ?? sanitizeIdentifier(
    raw.match(/\bcode:\s*([A-Za-z0-9_.:-]+)/i)?.[1] ?? httpStatusFromText(raw),
    VALID_CODE_RE,
    48,
  );
  const explicitCategoryRaw = cleanText(raw.match(/\bcategory:\s*([a-z_]+)/i)?.[1]);
  const explicitCategory =
    explicitCategoryRaw && VALID_REASON_CATEGORIES.has(explicitCategoryRaw as StreamErrorReasonCategory)
      ? (explicitCategoryRaw as StreamErrorReasonCategory)
      : undefined;

  const reasonCategory =
    explicitCategory ??
    classifyReasonFromSignals({
      rawText: raw,
      code: explicitCode,
      errorType,
      finishReason,
      nativeFinishReason,
      truncatedStream,
      providerStoppedError,
    });

  return {
    ...(upstreamProvider ? { upstreamProvider } : {}),
    ...(routedModel ? { routedModel } : {}),
    ...(responseId ? { responseId } : {}),
    ...(finishReason ? { finishReason } : {}),
    ...(nativeFinishReason ? { nativeFinishReason } : {}),
    ...(explicitCode ? { errorCode: explicitCode } : {}),
    ...(errorType ? { errorType } : {}),
    ...(reasonCategory ? { reasonCategory } : {}),
    truncatedStream,
    providerStoppedError,
  };
}

/** Merges structured diagnostics with any safe allowlisted fields from a raw string, discarding raw prose/secrets. */
export function toSafeStreamDiagnostics(
  diag?: SafeStreamDiagnostics,
  rawMessage?: string,
  currentModel?: string,
): SafeStreamDiagnostics {
  const parsed = rawMessage ? parseStreamErrorDiagnostics(rawMessage, diag?.errorCode) : undefined;
  const upstreamProvider = sanitizeIdentifier(diag?.upstreamProvider, VALID_PROVIDER_RE, 64) ?? parsed?.upstreamProvider;
  const rawRoutedModel = sanitizeIdentifier(diag?.routedModel, VALID_MODEL_RE, 128) ?? parsed?.routedModel;
  const routedModel = rawRoutedModel && rawRoutedModel !== currentModel ? rawRoutedModel : undefined;
  const responseId = sanitizeIdentifier(diag?.responseId, VALID_TRACE_ID_RE, 128) ?? parsed?.responseId;
  const finishReason = sanitizeIdentifier(diag?.finishReason, VALID_IDENTIFIER_RE, 64) ?? parsed?.finishReason;
  const nativeFinishReason =
    sanitizeIdentifier(diag?.nativeFinishReason, VALID_IDENTIFIER_RE, 64) ?? parsed?.nativeFinishReason;
  const errorCode = sanitizeIdentifier(diag?.errorCode, VALID_CODE_RE, 48) ?? parsed?.errorCode;
  const errorType = sanitizeIdentifier(diag?.errorType, VALID_IDENTIFIER_RE, 64) ?? parsed?.errorType ??
    (errorCode && transportErrorType(errorCode));
  const truncatedStream = diag?.truncatedStream || parsed?.truncatedStream || undefined;
  const providerStoppedError = diag?.providerStoppedError || parsed?.providerStoppedError || undefined;
  const explicitCat =
    diag?.reasonCategory && VALID_REASON_CATEGORIES.has(diag.reasonCategory) ? diag.reasonCategory : undefined;
  const reasonCategory =
    explicitCat ??
    parsed?.reasonCategory ??
    classifyReasonFromSignals({
      code: errorCode,
      errorType,
      finishReason,
      nativeFinishReason,
      truncatedStream,
      providerStoppedError,
    });

  return {
    ...(upstreamProvider ? { upstreamProvider } : {}),
    ...(routedModel ? { routedModel } : {}),
    ...(responseId ? { responseId } : {}),
    ...(finishReason ? { finishReason } : {}),
    ...(nativeFinishReason ? { nativeFinishReason } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(errorType ? { errorType } : {}),
    ...(truncatedStream ? { truncatedStream: true } : {}),
    ...(providerStoppedError ? { providerStoppedError: true } : {}),
    ...(reasonCategory ? { reasonCategory } : {}),
  };
}

/** Formats a bounded allowlisted diagnostic summary (`undefined` if no safe diagnostic tags exist). */
export function formatSafeDiagnosticSummary(
  diag: SafeStreamDiagnostics,
  opts?: { currentModel?: string },
): string | undefined {
  const parts: string[] = [];
  if (diag.errorCode) parts.push(`code=${diag.errorCode}`);
  if (diag.errorType) parts.push(`error_type=${diag.errorType}`);
  if (
    diag.nativeFinishReason &&
    diag.nativeFinishReason.toLowerCase() !== (diag.finishReason ?? "").toLowerCase()
  ) {
    parts.push(`native_finish_reason=${diag.nativeFinishReason}`);
  }
  if (diag.upstreamProvider) parts.push(`upstream=${diag.upstreamProvider}`);
  if (diag.routedModel && diag.routedModel !== opts?.currentModel) {
    parts.push(`routed_model=${diag.routedModel}`);
  }
  if (diag.responseId) parts.push(`ref=${diag.responseId}`);
  if (diag.reasonCategory) parts.push(`reason=${diag.reasonCategory}`);
  return parts.length > 0 ? parts.join(", ") : undefined;
}

/** Returns only bounded allowlisted diagnostic fields extracted from raw text and/or structured diagnostics. */
export function sanitizeDiagnosticDetail(raw: string | undefined, diag?: SafeStreamDiagnostics): string | undefined {
  return formatSafeDiagnosticSummary(toSafeStreamDiagnostics(diag, raw));
}

const enrichedMessages = new WeakSet<object>();

/**
 * Attaches `streamDiagnostics` (allowlisted safe fields only) to an errored assistant message and
 * rewrites `errorMessage` into a bounded, secret-free summary (`S7`, `DD3`). Idempotent.
 */
export function enrichStreamErrorMessage(
  message: { stopReason?: string; errorMessage?: string; model?: string; streamDiagnostics?: SafeStreamDiagnostics },
  diag: SafeStreamDiagnostics,
  response?: { providerId: string; status?: number },
): string | undefined {
  if (message.stopReason !== "error") return message.errorMessage;
  if (enrichedMessages.has(message)) return message.errorMessage;
  enrichedMessages.add(message);

  const safeDiag = toSafeStreamDiagnostics(diag, message.errorMessage, message.model);
  // An upstream provider can send its own 401 inside an already accepted OpenRouter stream.
  // Only the outer HTTP response speaks for the person's OpenRouter key.
  if (response?.providerId === "openrouter" && response.status && response.status !== 401 && safeDiag.reasonCategory === "auth") {
    safeDiag.reasonCategory = "upstream_error";
  }
  message.streamDiagnostics = safeDiag;

  let base = "Provider returned an error.";
  if (safeDiag.truncatedStream) base = "Stream ended without finish_reason";
  else if (safeDiag.providerStoppedError) base = "Provider stopped with: error";
  else if (safeDiag.finishReason) base = `Provider finish_reason: ${safeDiag.finishReason}`;
  else if (safeDiag.reasonCategory === "aborted") base = "Request was aborted.";

  const tags: string[] = [];
  if (safeDiag.errorCode) tags.push(`code: ${safeDiag.errorCode}`);
  if (safeDiag.errorType) tags.push(`error_type: ${safeDiag.errorType}`);
  if (
    safeDiag.nativeFinishReason &&
    safeDiag.nativeFinishReason.toLowerCase() !== (safeDiag.finishReason ?? "").toLowerCase()
  ) {
    tags.push(`native_finish_reason: ${safeDiag.nativeFinishReason}`);
  }
  if (safeDiag.upstreamProvider) tags.push(`upstream: ${safeDiag.upstreamProvider}`);
  if (safeDiag.routedModel && safeDiag.routedModel !== message.model) {
    tags.push(`routed_model: ${safeDiag.routedModel}`);
  }
  if (safeDiag.responseId) tags.push(`ref: ${safeDiag.responseId}`);
  if (safeDiag.reasonCategory) tags.push(`category: ${safeDiag.reasonCategory}`);

  const out = tags.length > 0 ? `${base} (${tags.join(", ")})` : base;
  message.errorMessage = out;
  return out;
}

const NON_RETRYABLE_STATUS_SET = new Set(["400", "401", "402", "403", "404", "413", "422", "429"]);
const NON_RETRYABLE_CATEGORIES = new Set<StreamErrorReasonCategory>([
  "not_configured",
  "zdr",
  "billing",
  "auth",
  "permission",
  "not_found",
  "context_length",
  "content_filter",
  "vision_unsupported",
  "local_unavailable",
  "context_changed",
  "local_refusal",
  "turn_limit",
  "tool_errors",
  "agent_sandbox",
  "invalid_request",
  "aborted",
]);
const NON_RETRYABLE_WORDING_RE = /aborted|cancelled|canceled|permission|withheld|not configured|unknown model/i;

/** Returns true only for transient mid-stream termination errors that are safe to retry when no output was emitted. */
export function isRetryableProviderStreamError(
  raw: string | undefined,
  diag?: SafeStreamDiagnostics,
): boolean {
  if ((!raw || !raw.trim()) && !diag) return false;
  if (raw && classifyFailure(raw) === "refused") return false;
  if (raw && NON_RETRYABLE_WORDING_RE.test(raw)) return false;

  const safe = toSafeStreamDiagnostics(diag, raw);
  if (safe.errorCode && NON_RETRYABLE_STATUS_SET.has(safe.errorCode)) return false;
  if (safe.reasonCategory && NON_RETRYABLE_CATEGORIES.has(safe.reasonCategory)) return false;
  if (safe.errorType && /^(?:moderation|content_filter|invalid_request|invalid_request_error)$/i.test(safe.errorType)) {
    return false;
  }

  const finishLower = safe.finishReason?.toLowerCase();
  if (finishLower === "content_filter" || isContentFilterNativeReason(safe.nativeFinishReason)) {
    return false;
  }

  return Boolean(
    finishLower === "error" ||
      finishLower === "network_error" ||
      safe.truncatedStream ||
      safe.providerStoppedError,
  );
}

/** Error wrapper indicating a single-shot completion failed with a retryable mid-stream error. */
export class RetryableProviderStreamError extends Error {
  readonly rawDetail: string;
  readonly diagnostics?: SafeStreamDiagnostics;
  constructor(message: string, rawDetail: string, diagnostics?: SafeStreamDiagnostics) {
    super(message);
    this.name = "RetryableProviderStreamError";
    this.rawDetail = rawDetail;
    this.diagnostics = diagnostics;
  }
}

function makeAbortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === "string" && reason ? reason : "Request was aborted.");
  err.name = "AbortError";
  return err;
}

/** Waits for `ms` milliseconds unless `signal` aborts first. */
export function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return sharedAbortableDelay(ms, signal, makeAbortError);
}
