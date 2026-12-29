// Plain-language error explanations for model verification and chat runs.
// Sign-in problems themselves are worded centrally in `renewal.ts`; everything else is sorted here.

import { translator } from "../../shared/messages.ts";
import type { ChatMessage, VerifyResult } from "../../shared/types.ts";
import { WORK_VOLUME_UNAVAILABLE } from "../broker/protocol.ts";
import type { TurnResult } from "../core/providers.ts";
import type { CredentialPlace } from "../disclosure/credential-place.ts";
import { isOpenRouterFreeModelId } from "../models/openrouter-models.ts";
import type { RunPhaseSnapshot } from "./session.ts";
import { classifyFailure } from "./renewal.ts";
import {
  formatSafeDiagnosticSummary,
  isContentFilterNativeReason,
  isMalformedToolNativeReason,
  type SafeStreamDiagnostics,
  sanitizeDiagnosticDetail,
  toSafeStreamDiagnostics,
} from "../models/stream-errors.ts";

export { sanitizeDiagnosticDetail };

/** Only thrown at the local worker boundary. Provider text cannot impersonate a local storage failure. */
export class WorkerStartupError extends Error {
  readonly card: NonNullable<ChatMessage["error"]>;

  constructor(error: unknown, locale: string) {
    const t = translator(locale);
    const raw = error instanceof Error ? error.message : "";
    const storage = raw === WORK_VOLUME_UNAVAILABLE;
    const busy = raw === "All process slots for this operation are in use.";
    const detail = t(storage ? "worker.storage" : busy ? "worker.busy" : "worker.startFailed");
    super(detail);
    this.card = {
      title: t(storage ? "worker.storageTitle" : "worker.title"),
      stage: t("worker.stage"),
      detail,
      hint: t(busy ? "worker.wait" : "worker.retry"),
      action: "retry",
    };
  }
}

function safeDiagnosticParenthetical(diag: SafeStreamDiagnostics): string {
  const parts = [
    diag.errorCode ? `code ${diag.errorCode}` : undefined,
    diag.errorType ? `type ${diag.errorType}` : undefined,
    diag.nativeFinishReason && diag.nativeFinishReason.toLowerCase() !== (diag.finishReason ?? "").toLowerCase()
      ? diag.nativeFinishReason
      : undefined,
    diag.responseId ? `ref ${diag.responseId}` : undefined,
  ].filter(Boolean);
  return parts.length > 0 ? ` (${parts.join(", ")})` : "";
}

type ErrorCard = NonNullable<ChatMessage["error"]>;

/** On Azure these usually mean a mistyped name or a company rule, and neither is fixed by choosing another model. */
function azureProblem(modelName: string, diag: SafeStreamDiagnostics): Pick<VerifyResult, "problem" | "hint"> | undefined {
  if (diag.errorType === "dns_lookup_failed") {
    return { problem: "That Azure resource was not found.", hint: "Check the resource name and your internet connection, then try again." };
  }
  if (diag.reasonCategory === "not_found") {
    return { problem: `Azure has no deployment with that name for ${modelName}.`, hint: "Copy the deployment name from the Foundry portal. A new deployment can take a few minutes." };
  }
  if (diag.reasonCategory === "auth") {
    return { problem: "Azure did not accept that key for this resource.", hint: "Check that the key and the address come from the same Azure resource." };
  }
  if (diag.reasonCategory === "permission") {
    return { problem: `Azure denied access to ${modelName}.`, hint: "Your company may have turned off API keys or limited which networks can reach this resource." };
  }
  return undefined;
}

/** Unswitch stopped this request itself. The provider never saw it, so nothing here may blame the provider. */
function refusedLocally(provider: string, kind: string | undefined, locale?: string): Pick<ErrorCard, "title" | "detail"> {
  const t = translator(locale);
  switch (kind) {
    case "approval_declined":
      return { title: t("modelError.notApprovedTitle"), detail: t("modelError.declined", { provider }) };
    case "approval_missing":
      return { title: t("modelError.notApprovedTitle"), detail: t("modelError.unanswered", { provider }) };
    case "secret_blocked":
      return { title: t("modelError.secretTitle"), detail: t("modelError.secretChat", { provider }) };
    case "content_unchecked":
      return { title: t("modelError.uncheckedTitle"), detail: t("modelError.unchecked", { provider }) };
    case "approvals_full":
      return { title: t("modelError.fullTitle"), detail: t("modelError.full") };
    default:
      return { title: t("modelError.uncheckedTitle"), detail: t("modelError.noPermissions", { provider }) };
  }
}

/** Names the part that stopped the request, with a step that can clear it. The same request would fail again. */
function credentialCard(provider: string, place: CredentialPlace | undefined, task: "schedule" | "today" | undefined, locale?: string): ErrorCard {
  const t = translator(locale);
  const card = (key: Parameters<typeof t>[0], next: Pick<ErrorCard, "action" | "secondaryAction">): ErrorCard =>
    ({ title: t("modelError.secretTitle"), detail: t(key, { provider }), ...next });
  switch (place) {
    case "memory": return card("modelError.secretMemory", { action: "retry", secondaryAction: "memory" });
    case "instructions": return card("modelError.secretInstructions", { action: "retry" });
    case "tools": return card("modelError.secretTools", { action: "retry", secondaryAction: "connections" });
  }
  // Retrying a scheduled run keeps its chat and this text. Only a run started from Scheduled tasks gets a new chat.
  if (task === "schedule") return card(place === "message" ? "modelError.secretTask" : "modelError.secretRun", { action: "new-chat", secondaryAction: "schedules" });
  // Trying a Today run again already opens a new chat.
  if (task === "today") return card("modelError.secretRun", { action: "retry" });
  switch (place) {
    case "message": return card("modelError.secretMessage", { action: "new-chat" });
    case "attachment": return card("modelError.secretAttachment", { action: "new-chat" });
    case "earlier": return card("modelError.secretEarlier", { action: "new-chat" });
    case "reply": return card("modelError.secretReply", { action: "new-chat" });
    case "result": return card("modelError.secretResult", { action: "new-chat" });
    default: return card("modelError.secretChat", { action: "new-chat" });
  }
}
const SERVICE_STATUS = /^(?:408|5\d\d)$/;

/** Renewal groups server failures and connection problems together. For a user, a server
 * that answered with an error calls for different advice than a failed DNS lookup. */
function connectionProblem(provider: string, diag: SafeStreamDiagnostics, locale?: string): Pick<ErrorCard, "title" | "detail"> {
  const t = translator(locale);
  const code = diag.errorCode;
  if (code && SERVICE_STATUS.test(code)) {
    const timeout = ["408", "504", "522", "524"].includes(code);
    const detail = timeout ? "modelError.httpTimeout"
      : code === "502" ? "modelError.badGateway"
      : code === "503" && provider === "OpenRouter" ? "modelError.noRoute"
      : "modelError.server";
    return {
      title: t(timeout ? "modelError.timeoutTitle" : "modelError.serverTitle", { provider }),
      detail: t(detail, { provider, code }),
    };
  }
  const title = t("modelError.connectionTitle", { provider });
  switch (diag.errorType) {
    case "dns_lookup_failed":
      return { title, detail: t("modelError.dns", { provider }) };
    case "tls_setup_failed":
      return { title, detail: t("modelError.tls", { provider }) };
    case "connection_refused":
      return { title, detail: t("modelError.refused", { provider }) };
    case "connection_reset":
      return { title, detail: t("modelError.reset", { provider }) };
    case "peer_closed_before_headers":
      return { title, detail: t("modelError.closed", { provider }) };
    case "http_worker_before_headers":
      return { title, detail: t("modelError.worker", { provider }) };
    case "http_gateway_busy":
      return { title: t("modelError.busyTitle"), detail: t("modelError.busy", { provider }) };
    case "http_worker_interrupted":
    case "malformed_stream":
      return {
        title: t("modelError.interruptedTitle"),
        detail: t(diag.errorType === "malformed_stream" ? "modelError.malformed" : "modelError.interrupted", { provider }),
      };
    case "connection_timeout":
    case "response_timeout":
      return {
        title: t("modelError.timeoutTitle", { provider }),
        detail: t(diag.errorType === "response_timeout" ? "modelError.responseTimeout" : "modelError.timeout", { provider }),
      };
    default:
      return { title, detail: t("modelError.connection", { provider }) };
  }
}

function isConnectionProblem(diag: SafeStreamDiagnostics, kind: ReturnType<typeof classifyFailure>): boolean {
  return diag.reasonCategory === "network" ||
    ((!diag.reasonCategory || diag.reasonCategory === "upstream_error") &&
      (kind === "unreachable" || SERVICE_STATUS.test(diag.errorCode ?? "") || diag.errorType === "malformed_stream"));
}

/** Explains a failed provider verification in plain words without echoing raw upstream prose or credentials. */
export function explainVerifyFailure(
  providerName: string,
  modelName: string,
  raw: string,
  signedIn = false,
  diag?: SafeStreamDiagnostics,
  opts?: { localOnly?: boolean },
): Pick<VerifyResult, "problem" | "hint"> {
  const localOnly = opts?.localOnly === true || providerName === "Local LLM";
  const merged = toSafeStreamDiagnostics(diag, raw);
  const finishLower = merged.finishReason?.toLowerCase();
  const isStreamTermination = Boolean(finishLower || merged.truncatedStream || merged.providerStoppedError);
  const kind = classifyFailure(raw);

  if (merged.reasonCategory === "aborted") {
    return { problem: "The connection test was cancelled.", hint: "Try the connection test again." };
  }
  if (merged.reasonCategory === "local_refusal") {
    const { title, detail } = refusedLocally(providerName, merged.errorType);
    return { problem: title, hint: detail };
  }
  if (merged.reasonCategory === "context_changed") {
    return {
      problem: "The connection or permissions changed during the test.",
      hint: "Run the connection test again with the current settings.",
    };
  }
  const azure = providerName === "Azure AI Foundry" ? azureProblem(modelName, merged) : undefined;
  if (azure) return azure;
  if (signedIn && merged.reasonCategory === "auth") {
    return { problem: "Your sign-in has expired.", hint: `${providerName} is asking you to sign in again.` };
  }
  if (signedIn && merged.reasonCategory === "oauth_refresh_network") {
    return {
      problem: `Could not reach ${providerName}.`,
      hint: "Your sign-in could not be renewed just now. Check your internet connection and try again.",
    };
  }
  if (merged.reasonCategory === "not_configured") {
    if (localOnly) {
      return {
        problem: `${modelName} is not downloaded yet.`,
        hint: "Download the model weights in Model settings first, then try again.",
      };
    }
    return { problem: "No key has been added yet.", hint: `Paste your ${providerName} key to continue.` };
  }
  if (merged.reasonCategory === "local_unavailable") {
    return {
      problem: "Could not start the local model.",
      hint: "Make sure enough free RAM/VRAM is available and try again.",
    };
  }
  if (merged.reasonCategory === "context_length") {
    return {
      problem: `${modelName} exceeded its context limit.`,
      hint: "Try a shorter message or choose a larger-context model.",
    };
  }
  if (merged.reasonCategory === "invalid_request") {
    return {
      problem: `${modelName} could not process the verification request.`,
      hint: "Try again, or pick a different model.",
    };
  }
  if (merged.reasonCategory === "auth") {
    if (localOnly) {
      return {
        problem: "The local model could not be verified.",
        hint: "Check Local LLM in Model settings, or try another model.",
      };
    }
    return {
      problem: "That key was not accepted.",
      hint: `Check that the whole key was copied and that it is a ${providerName} key.`,
    };
  }
  if (merged.reasonCategory === "billing") {
    return {
      problem: "The key works, but the account cannot answer right now.",
      hint: "It may be out of credit or over a usage limit. Check billing with the provider, then try again.",
    };
  }
  if (merged.reasonCategory === "permission") {
    if (localOnly) {
      return {
        problem: `${modelName} could not run on this device.`,
        hint: "Check Local LLM in Model settings, or try another model.",
      };
    }
    return {
      problem: `${providerName} denied access to ${modelName}.`,
      hint: "Check model permissions and account restrictions, or pick a different model.",
    };
  }
  if (merged.reasonCategory === "zdr") {
    if (isOpenRouterFreeModelId(merged.routedModel ?? "") || /\(free\)\s*$/i.test(modelName)) {
      return {
        problem: `${modelName} was blocked by your OpenRouter data policy.`,
        hint: "Free endpoints often log or train on prompts. Adjust OpenRouter privacy settings or pick a Zero Data Retention paid model.",
      };
    }
    return {
      problem: `${modelName} does not have a Zero Data Retention (ZDR) endpoint available right now.`,
      hint: providerName === "TrustedRouter"
        ? "Unswitch requires Zero Data Retention on TrustedRouter. Pick another model or try TrustedRouter ZDR."
        : "Unswitch enforces OpenRouter Zero Data Retention by default. Pick another ZDR-enabled model or try OpenRouter Auto.",
    };
  }
  if (merged.reasonCategory === "not_found") {
    if (localOnly) {
      return {
        problem: `${modelName} could not be found on this device.`,
        hint: "Download the model weights or pick another local model.",
      };
    }
    return { problem: `${modelName} is not available on this account.`, hint: "Pick a different model and try again." };
  }
  if (!isStreamTermination && isConnectionProblem(merged, kind)) {
    if (localOnly) {
      return {
        problem: "Could not reach the local model.",
        hint: "Check available memory or try starting the model again.",
      };
    }
    const { title, detail } = connectionProblem(providerName, merged);
    return { problem: title, hint: detail };
  }
  if (
    finishLower === "content_filter" ||
    merged.reasonCategory === "content_filter" ||
    isContentFilterNativeReason(merged.nativeFinishReason)
  ) {
    return {
      problem: `${modelName} blocked the verification response.`,
      hint: "Pick a different model, or try again.",
    };
  }
  if (finishLower === "error" || finishLower === "network_error" || merged.truncatedStream || merged.providerStoppedError) {
    if (localOnly) {
      return {
        problem: "The local model stopped mid-response.",
        hint: "Check available memory or pick a different local model.",
      };
    }
    return {
      problem: `${providerName} stopped mid-response.`,
      hint: "The upstream provider returned an error while streaming. Try again, or pick a different model.",
    };
  }
  return { problem: `${providerName} returned an error.`, hint: "Try again, or pick a different model." };
}

/** Explains a failed chat run in plain, user-safe words using only allowlisted diagnostics (`S7`, `DD3`). */
export function friendlyRunError(
  providerName: string,
  raw: string,
  diag?: SafeStreamDiagnostics,
  opts?: { localOnly?: boolean; locale?: string; phase?: RunPhaseSnapshot; failedRequest?: TurnResult["failedRequest"];
    credentialPlace?: CredentialPlace; task?: "schedule" | "today" },
): ErrorCard {
  const localOnly = opts?.localOnly === true || providerName === "Local LLM";
  const merged = toSafeStreamDiagnostics(diag, raw);
  const finishLower = merged.finishReason?.toLowerCase();
  const isStreamTermination = Boolean(finishLower || merged.truncatedStream || merged.providerStoppedError);
  const kind = classifyFailure(raw);
  const upstreamSuffix = merged.upstreamProvider ? ` (${merged.upstreamProvider})` : "";
  const nativeTag = merged.nativeFinishReason ? ` (${merged.nativeFinishReason})` : "";
  const infoSuffix = safeDiagnosticParenthetical(merged);
  const t = translator(opts?.locale);

  // Keep diagnostics out of spoken replies and completion notifications, which use only the detail.
  const providerError = (card: Pick<ErrorCard, "title" | "detail" | "action">): ErrorCard => {
    const phase = opts?.phase;
    const request = opts?.failedRequest;
    const stage = phase?.kind === "waiting-for-model" && phase.label
      ? t("timeout.modelStage", { modelName: phase.label, stepsNote: t("timeout.steps", { count: phase.stepsCompleted }) })
      : undefined;
    const technicalDetails = [
      formatSafeDiagnosticSummary(merged),
      merged.finishReason && `finish_reason=${merged.finishReason}`,
      request && `attempts=${request.attempts}, elapsed_ms=${request.elapsedMs}, failed_at=${new Date(request.failedAt).toISOString()}`,
    ].filter(Boolean).join("\n");
    return { action: "retry", ...card, ...(stage && { stage }), ...(technicalDetails && { technicalDetails }) };
  };

  if (/macOS is waiting for permission to access/i.test(raw)) {
    const match = /macOS is waiting for permission to access "([^"]{1,80})"/.exec(raw);
    const folderLabel = match?.[1];
    return {
      title: "macOS folder permission is waiting",
      stage: folderLabel ? `Waiting on macOS permission for “${folderLabel}”` : "Blocked on macOS folder permission",
      detail: folderLabel
        ? `macOS paused access to the shared “${folderLabel}” folder while waiting on a system permission prompt.`
        : "macOS paused access to a shared cloud or local folder while waiting on a system permission prompt.",
      hint: "Check this computer for a macOS permission dialog, or run this task manually once while watching.",
      action: "run-manual",
      secondaryAction: "folders",
    };
  }

  // The runtime words this refusal in the person's language. The broker always answers in English.
  if (merged.errorType === "secret_blocked" || raw === t("disclosure.credentialsBlocked")) {
    return credentialCard(providerName, opts?.credentialPlace, opts?.task, opts?.locale);
  }
  if (merged.reasonCategory === "local_refusal") {
    return { ...refusedLocally(providerName, merged.errorType, opts?.locale), action: "retry" };
  }
  if (merged.reasonCategory === "billing") {
    return providerError({
      title: "The model account cannot answer right now",
      detail: merged.errorCode === "429"
        ? `${providerName} limited the request rate (HTTP 429). Wait a moment before trying again.`
        : `${providerName} reports a usage or billing limit${infoSuffix}. Check your account with the provider, or switch models.`,
      action: "model-settings",
    });
  }
  if (merged.reasonCategory === "zdr") {
    if (isOpenRouterFreeModelId(merged.routedModel ?? "")) {
      return {
        title: "OpenRouter privacy settings blocked this free model",
        detail: "Free endpoints often log or train on prompts. Adjust OpenRouter privacy settings or switch to a Zero Data Retention paid model.",
        action: "model-settings",
      };
    }
    return {
      title: "No Zero Data Retention endpoint available",
      detail: providerName === "TrustedRouter"
        ? "Unswitch requires Zero Data Retention (ZDR) on TrustedRouter. Choose another model or switch to TrustedRouter ZDR."
        : "Unswitch requires OpenRouter Zero Data Retention (ZDR). Choose another ZDR-enabled model or switch to OpenRouter Auto.",
      action: "model-settings",
    };
  }
  if (merged.reasonCategory === "context_length") {
    if (!localOnly && merged.errorType === "request_too_large") {
      return providerError({ title: t("modelError.sizeTitle"), detail: t("modelError.size", { provider: providerName }) });
    }
    if (localOnly) {
      return {
        title: "This conversation is too long for this local model",
        detail: `${providerName} reached its context limit${infoSuffix}. Start a new chat or switch to a larger-context model.`,
        action: "model-settings",
      };
    }
    return {
      title: "This conversation is too long for one reply",
      detail: `${providerName}${upstreamSuffix} reached its context limit${infoSuffix}. Start a new chat or switch to a larger-context model.`,
      action: "retry",
    };
  }
  if (merged.reasonCategory === "vision_unsupported") {
    return {
      title: "The model does not accept images here",
      detail: `${providerName}${upstreamSuffix} does not support image input on this model${infoSuffix}. Remove images or choose a vision-capable model.`,
      action: "model-settings",
    };
  }
  if (merged.reasonCategory === "not_found") {
    return {
      title: "This model is unavailable",
      detail: `${providerName}${upstreamSuffix} reported that this model is unavailable${infoSuffix}. Pick a different model and try again.`,
      action: "model-settings",
    };
  }
  if (
    finishLower === "content_filter" ||
    merged.reasonCategory === "content_filter" ||
    isContentFilterNativeReason(merged.nativeFinishReason)
  ) {
    return providerError({
      title: "The model blocked this response",
      detail: `${providerName}${upstreamSuffix} stopped the reply due to a content or safety filter${nativeTag}. Try rephrasing your request or switching models.`,
    });
  }
  if (isMalformedToolNativeReason(merged.nativeFinishReason) || merged.reasonCategory === "malformed_tool") {
    return {
      title: "The model generated an invalid tool call",
      detail: `${providerName}${upstreamSuffix} aborted the response (${merged.nativeFinishReason ?? "malformed_tool"}). Try again, or switch models if it keeps happening.`,
      action: "retry",
    };
  }
  if (merged.reasonCategory === "invalid_request") {
    return {
      title: "The model could not process this request",
      detail: `${providerName}${upstreamSuffix} rejected the request${infoSuffix}. Try again, start a new chat, or switch models.`,
      action: "retry",
    };
  }
  if (merged.reasonCategory === "context_changed") {
    return {
      title: "The model or permissions changed",
      detail: "The selected model or sharing permissions changed while this reply was running, so it stopped before the next step. Try again to continue.",
      action: "retry",
    };
  }
  if (merged.reasonCategory === "turn_limit") {
    return {
      title: "This reply stopped after too many steps",
      detail: "The model reached the step limit for a single reply. Try a narrower request, or switch models.",
      action: "retry",
    };
  }
  if (merged.reasonCategory === "tool_errors") {
    return {
      title: "This reply stopped after repeated errors",
      detail: "The model kept making requests that failed or were refused, so the reply ended. Try again, or switch models.",
      action: "retry",
    };
  }
  if (merged.reasonCategory === "agent_sandbox") {
    return {
      title: "The assistant worker stopped unexpectedly",
      detail: "The local turn worker closed or stopped responding before finishing. Try again.",
      action: "retry",
    };
  }
  const unreachableCandidate = isConnectionProblem(merged, kind);
  if (merged.reasonCategory === "local_unavailable" || (localOnly && !isStreamTermination && unreachableCandidate)) {
    return {
      title: "The local model could not respond",
      detail: `${providerName} could not start or stopped responding${infoSuffix}. Check available memory or choose another model, then try again.`,
      action: "model-settings",
    };
  }
  if (!isStreamTermination && unreachableCandidate) {
    return providerError(connectionProblem(providerName, merged, opts?.locale));
  }
  if (merged.reasonCategory === "auth" || merged.reasonCategory === "permission") {
    if (localOnly) {
      return {
        title: "The local model needs attention",
        detail: `${providerName} could not run this request${infoSuffix}. Check Local LLM in Model settings, or switch models.`,
        action: "model-settings",
      };
    }
    if (merged.reasonCategory === "permission") {
      return providerError({
        title: "The model request was denied",
        detail: `${providerName} denied access${infoSuffix}. Check model permissions and account restrictions, or switch models.`,
        action: "model-settings",
      });
    }
    return {
      title: "The model connection needs attention",
      detail: `${providerName} did not accept the saved credentials${infoSuffix}. Check your sign-in or key, then try again.`,
      action: "model-settings",
    };
  }
  if (finishLower === "network_error" || merged.truncatedStream) {
    return providerError({
      title: t("modelError.interruptedTitle"),
      detail: t("modelError.interrupted", { provider: providerName + upstreamSuffix }),
    });
  }
  if (finishLower === "error" || merged.providerStoppedError) {
    const detail = infoSuffix
      ? `${providerName}${upstreamSuffix} stopped mid-response${infoSuffix}. Try again, or switch models if it keeps happening.`
      : `${providerName}${upstreamSuffix} encountered an upstream provider error mid-response. Try again, or switch models if it keeps happening.`;
    return providerError({ title: "The model failed mid-response", detail });
  }
  const safeSummary = formatSafeDiagnosticSummary(merged);
  return {
    title: "The model returned an error",
    detail: safeSummary
      ? `${providerName}${upstreamSuffix} returned an error (${safeSummary}). Try again, or switch models.`
      : `Unswitch could not complete the request to ${providerName}. No error code was available. Check the connection in Model settings.`,
    action: "retry",
  };
}
