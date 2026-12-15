// Plain-language error explanations for model verification and chat runs.
// Sign-in problems themselves are worded centrally in `renewal.ts`; everything else is sorted here.

import { translator } from "../../shared/messages.ts";
import type { ChatMessage, VerifyResult } from "../../shared/types.ts";
import { WORK_VOLUME_UNAVAILABLE } from "../broker/protocol.ts";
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

  if (signedIn && (kind === "refused" || merged.reasonCategory === "auth")) {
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
      problem: `This key does not have access to ${modelName}.`,
      hint: "Pick a different model, or enable this one in your provider account.",
    };
  }
  if (merged.reasonCategory === "zdr") {
    return {
      problem: `${modelName} does not have a Zero Data Retention (ZDR) endpoint available right now.`,
      hint: "Unswitch enforces OpenRouter Zero Data Retention by default. Pick another ZDR-enabled model or try OpenRouter Auto.",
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
  if (!isStreamTermination && (kind === "unreachable" || merged.reasonCategory === "network")) {
    if (localOnly) {
      return {
        problem: "Could not reach the local model.",
        hint: "Check available memory or try starting the model again.",
      };
    }
    return {
      problem: `Could not reach ${providerName}.`,
      hint: "Check your internet connection and try again.",
    };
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
  opts?: { localOnly?: boolean },
): NonNullable<ChatMessage["error"]> {
  const localOnly = opts?.localOnly === true || providerName === "Local LLM";
  const merged = toSafeStreamDiagnostics(diag, raw);
  const finishLower = merged.finishReason?.toLowerCase();
  const isStreamTermination = Boolean(finishLower || merged.truncatedStream || merged.providerStoppedError);
  const kind = classifyFailure(raw);
  const upstreamSuffix = merged.upstreamProvider ? ` (${merged.upstreamProvider})` : "";
  const nativeTag = merged.nativeFinishReason ? ` (${merged.nativeFinishReason})` : "";
  const infoSuffix = safeDiagnosticParenthetical(merged);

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

  if (merged.reasonCategory === "billing") {
    return {
      title: "The model account cannot answer right now",
      detail: merged.errorCode === "429"
        ? `${providerName} limited the request rate (HTTP 429). Wait a moment before trying again.`
        : `${providerName} reports a usage or billing limit${infoSuffix}. Check your account with the provider, or switch models.`,
      action: "model-settings",
    };
  }
  if (merged.reasonCategory === "zdr") {
    return {
      title: "No Zero Data Retention endpoint available",
      detail: "Unswitch requires OpenRouter Zero Data Retention (ZDR). Choose another ZDR-enabled model or switch to OpenRouter Auto.",
      action: "model-settings",
    };
  }
  if (merged.reasonCategory === "context_length") {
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
    return {
      title: "The model blocked this response",
      detail: `${providerName}${upstreamSuffix} stopped the reply due to a content or safety filter${nativeTag}. Try rephrasing your request or switching models.`,
      action: "retry",
    };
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
      detail: "The model hit the step or repeated tool-error limit for a single reply. Try a narrower request, or switch models.",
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
  if (merged.errorType === "http_worker_interrupted" || merged.errorType === "malformed_stream") {
    return {
      title: "The model response was interrupted",
      stage: `Reading the reply from ${providerName}`,
      detail: merged.errorType === "malformed_stream"
        ? "The reply contained unreadable data. Try again, or switch models if this keeps happening."
        : "The connection closed before Unswitch finished reading the reply. Try again.",
      action: "retry",
    };
  }
  const unreachableCandidate =
    merged.reasonCategory === "network" ||
    (kind === "unreachable" && (!merged.reasonCategory || merged.reasonCategory === "upstream_error"));
  if (merged.reasonCategory === "local_unavailable" || (localOnly && !isStreamTermination && unreachableCandidate)) {
    return {
      title: "The local model could not respond",
      detail: `${providerName} could not start or stopped responding${infoSuffix}. Check available memory or choose another model, then try again.`,
      action: "model-settings",
    };
  }
  if (!isStreamTermination && unreachableCandidate) {
    return { title: `Could not reach ${providerName}`, detail: "Check your internet connection and try again.", action: "retry" };
  }
  if (kind === "refused" || merged.reasonCategory === "auth" || merged.reasonCategory === "permission") {
    if (localOnly) {
      return {
        title: "The local model needs attention",
        detail: `${providerName} could not run this request${infoSuffix}. Check Local LLM in Model settings, or switch models.`,
        action: "model-settings",
      };
    }
    return {
      title: "The model connection needs attention",
      detail: merged.reasonCategory === "permission"
        ? `${providerName} denied access${infoSuffix}. Check the model permissions for your account.`
        : `${providerName} did not accept the saved credentials${infoSuffix}. Check your sign-in or key, then try again.`,
      action: "model-settings",
    };
  }
  if (finishLower === "network_error" || merged.truncatedStream) {
    return {
      title: "The model response was interrupted",
      detail: `${providerName}${upstreamSuffix} cut off the stream before finishing. Try again, or switch models if it keeps happening.`,
      action: "retry",
    };
  }
  if (finishLower === "error" || merged.providerStoppedError) {
    const detail = infoSuffix
      ? `${providerName}${upstreamSuffix} stopped mid-response${infoSuffix}. Try again, or switch models if it keeps happening.`
      : `${providerName}${upstreamSuffix} encountered an upstream provider error mid-response. Try again, or switch models if it keeps happening.`;
    return {
      title: "The model failed mid-response",
      detail,
      action: "retry",
    };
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
