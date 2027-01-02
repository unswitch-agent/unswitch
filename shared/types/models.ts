// Model provider and sign-in types.

import type { AzureAccount, AzureSetup } from "../azure.ts";
import type { OwnModel, OwnServer, ServerRequest } from "../own-server.ts";

export type ThinkingEffort = "off" | "low" | "medium" | "high" | "max";

export const THINKING_EFFORTS: readonly ThinkingEffort[] = ["off", "low", "medium", "high", "max"];
export const DEFAULT_THINKING_EFFORT: ThinkingEffort = "medium";

/** Clamps a desired thinking effort to the nearest level a model supports. */
export function clampEffortForModel(
  desired: ThinkingEffort,
  supported?: readonly ThinkingEffort[],
): ThinkingEffort | undefined {
  if (!supported || supported.length === 0) return undefined;
  if (supported.includes(desired)) return desired;
  const rank = (level: ThinkingEffort) => THINKING_EFFORTS.indexOf(level);
  const target = rank(desired);
  const lower = supported.filter((level) => rank(level) <= target);
  if (lower.length > 0) return lower[lower.length - 1];
  return supported[0];
}

export interface ModelRef {
  provider: string;
  id: string;
}

export interface ModelInfo extends ModelRef {
  name: string;
  note?: string;
  recommended?: boolean;
  /** True for rate-limited zero-cost models (e.g. OpenRouter :free roster) intended for testing, not production. */
  free?: boolean;
  /** OpenRouter's current list has someone who answers with this model without keeping what was sent. */
  noRetention?: boolean;
  /** Thinking effort levels this model supports, in ascending order. Omitted for non-reasoning models. */
  thinkingLevels?: ThinkingEffort[];
}

export type RouteKind = "api-key" | "sign-in" | "claude-code" | "local";

export interface ProviderRoute {
  kind: RouteKind;
  label: string;
  detail: string;
  /** Whether this route is ready to use on this computer. */
  available: boolean;
}

export type ProviderStatus = "ready" | "needs-setup";

export interface ProviderInfo {
  id: string;
  name: string;
  /** Short maker / product line, e.g. "Claude". */
  product: string;
  tagline: string;
  routes: ProviderRoute[];
  status: ProviderStatus;
  recommended?: boolean;
  /** Brief privacy/data-retention note shown during setup and settings (e.g. OpenRouter ZDR). */
  privacyNote?: string;
  privacyUrl?: string;
  privacyUrlLabel?: string;
  /** True when the provider runs strictly offline on this computer with zero network egress. */
  localOnly?: boolean;
  /** Set when a saved sign-in stopped working and the provider wants a new one. */
  attention?: string;
  /** Where the active credential comes from, e.g. "Saved key" or "Signed in". */
  source?: string;
  /** How this provider is connected right now. */
  auth?: "key" | "sign-in" | "claude-code" | "local";
  /** Label of the browser sign-in this provider offers, e.g. "Sign in with ChatGPT". */
  signInLabel?: string;
  /** For providers that run through an app on this computer (Claude Code): whether it was found. */
  installed?: boolean;
  keyHint?: string;
  keyPlaceholder?: string;
  keyHelp?: string;
  /** Optional direct URL where the user can create or copy an API key (e.g. Google AI Studio). */
  keyUrl?: string;
  keyUrlLabel?: string;
  billingNote?: string;
  /** The connected Azure resource and the deployment used for each model on it. */
  azure?: AzureAccount;
  /** Only for a connected server of the person's own. */
  server?: OwnServer;
  /** The model recommended for background tasks when "Faster model" is on. */
  fasterModel?: string;
  models: ModelInfo[];
}

/** What a connection test needs. A server of the person's own is tested with its address instead of a model from a list. */
export type VerifyRequest = { key?: string; modelId?: string; azure?: AzureSetup } | (ServerRequest & { model: OwnModel });

/** What a server of the person's own answered when asked for its models. Without `models`, it does not list them. */
export interface ServerModels { models?: OwnModel[]; problem?: string; hint?: string }

export interface VerifyResult {
  ok: boolean;
  model?: ModelInfo;
  /** Plain-language problem and what to do about it. */
  problem?: string;
  hint?: string;
  detail?: string;
}

/** Progress of a browser sign-in (model providers or Composio). The browser never sees tokens. */
export interface SignInState {
  providerId: string;
  status: "idle" | "starting" | "waiting" | "finishing" | "done" | "error";
  /** Page the person should open to sign in. */
  url?: string;
  instructions?: string;
  /** One-time code to type on the sign-in page, when the provider uses one. */
  code?: string;
  progress?: string;
  /** Something the flow needs typed or chosen, e.g. pasting the address after signing in. */
  prompt?: {
    id: string;
    kind: "text" | "secret" | "select" | "code";
    message: string;
    placeholder?: string;
    options?: { id: string; label: string; description?: string }[];
    /** What to bring back from the sign-in page when it cannot return to this device by itself. */
    paste?: "code" | "address";
    /** The last answer was not what this sign-in needs, so it asks again. */
    rejected?: boolean;
  };
  error?: string;
}
