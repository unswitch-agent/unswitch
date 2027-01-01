// Claude Code installation/auth status, browser login bridge, sign-out, and verification.

import type { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import type { SignInPrompter } from "../../core/providers.ts";
import type { BrokerChildHandle } from "../../broker/client.ts";
import { brandCopy } from "../../../shared/brand.ts";
import { SIGN_IN_WAIT_MS } from "../../../shared/sign-in.ts";
import type { ModelInfo, ProviderInfo, SignInState, VerifyResult } from "../../../shared/types.ts";
import { getBrokerClient } from "../../broker/client.ts";
import { isResetting } from "../../store/db.ts";
import { classifyFailure, registerSignIn, SignInExpired, signInAttention, signInRefused, signInSettled } from "../renewal.ts";
import { recommendedFasterModel } from "../background-model.ts";
import { exec, parseJsonObject, spawnClaudeCodeAsync, tail } from "./cli.ts";

const LINKED_BLOB_KEY = "claude-code:linked";

export interface ClaudeCodeStatus {
  installed: boolean;
  version?: string;
  signedIn: boolean;
  method?: string;
}

const STATUS_TTL_MS = 15_000;
const SIGN_IN_PAGE_TIMEOUT_MS = 30_000;
const VERIFY_TIMEOUT_MS = 90_000;

let cachedStatus: { at: number; value: ClaudeCodeStatus } | null = null;
let statusInFlight: Promise<ClaudeCodeStatus> | null = null;
let brokerLinkedCache: boolean | null = null;

/** Pre-loads the non-secret `claude-code:linked` flag from the outside Vault Broker at runtime startup. */
export async function syncClaudeCodeLinkedFromBroker(): Promise<void> {
  const val = await getBrokerClient().call<boolean | null>("vault.getFlag", { key: LINKED_BLOB_KEY }).catch(() => null);
  brokerLinkedCache = val === true;
}

/**
 * True only when the user explicitly linked Claude Code to this app.
 * Records the user's connection state independently of whether the private broker-managed
 * `CLAUDE_CONFIG_DIR` profile still holds an earlier CLI sign-in.
 */
export function isClaudeCodeLinked(): boolean {
  if (isResetting()) return false;
  return brokerLinkedCache === true;
}

export function setClaudeCodeLinked(linked: boolean): Promise<void> {
  brokerLinkedCache = linked;
  forgetStatus();
  return getBrokerClient().call("vault.setFlag", { key: LINKED_BLOB_KEY, value: linked ? true : null }).then(() => undefined, () => undefined);
}

/** Disconnects Claude Code in Unswitch without signing the CLI out of its private `CLAUDE_CONFIG_DIR` profile. */
export function unlinkClaudeCode(): Promise<void> {
  signInSettled("claude-code");
  return setClaudeCodeLinked(false);
}

/** A check that is still running may describe the earlier sign-in, so its answer is not kept either. */
function forgetStatus(): void {
  cachedStatus = null;
  statusInFlight = null;
}

async function readStatus(): Promise<ClaudeCodeStatus> {
  try {
    // Delegate Claude CLI discovery strictly to the outside broker so Linux runtime sandboxes
    // (which do not mount `$HOME/.local/bin`) never disagree with the broker (`F55`).
    const versionRun = await exec({ action: "version" }, { timeoutMs: 10_000 });
    if (versionRun.code !== 0) return { installed: false, signedIn: false };
    const version = /\d+\.\d+\.\d+/.exec(versionRun.stdout)?.[0];
    const authRun = await exec({ action: "status" }, { timeoutMs: 15_000 });
    const info = parseJsonObject(authRun.stdout);
    const signedIn = authRun.code === 0 && info?.loggedIn === true;
    const method = typeof info?.authMethod === "string" && info.authMethod !== "none" ? info.authMethod : undefined;
    return { installed: true, version, signedIn, method: signedIn ? method : undefined };
  } catch {
    return { installed: false, signedIn: false };
  }
}

export async function claudeCodeStatus(force = false): Promise<ClaudeCodeStatus> {
  if (!force && cachedStatus && Date.now() - cachedStatus.at < STATUS_TTL_MS) return cachedStatus.value;
  if (!force && statusInFlight) return statusInFlight;
  const request = readStatus().then((value) => {
    if (statusInFlight === request) {
      cachedStatus = { at: Date.now(), value };
      statusInFlight = null;
    }
    return value;
  });
  statusInFlight = request;
  return request;
}

registerSignIn({
  id: "claude-code",
  name: "Claude Code",
  expiresAt: async () => {
    if (!isClaudeCodeLinked()) return undefined;
    const status = await claudeCodeStatus();
    return status.installed && status.signedIn ? null : undefined;
  },
  renew: async () => {
    if (!isClaudeCodeLinked()) return;
    const status = await claudeCodeStatus();
    if (status.installed && !status.signedIn) throw new SignInExpired("Claude Code reports that it is signed out.");
  },
});

/** Clears cached status and marks Claude Code as needing sign-in when a request is refused. */
export function claudeCodeRefused(raw: string): Error {
  forgetStatus();
  return signInRefused("claude-code", raw) ?? new Error(raw);
}

export function claudeCodeModels(): ModelInfo[] {
  return [
    {
      provider: "claude-code",
      id: "sonnet",
      name: "Claude Sonnet",
      note: "Fast and capable. A good everyday choice.",
      recommended: true,
      thinkingLevels: ["low", "medium", "high", "max"],
    },
    {
      provider: "claude-code",
      id: "opus",
      name: "Claude Opus",
      note: "More thorough on complex work.",
      thinkingLevels: ["low", "medium", "high", "max"],
    },
    {
      provider: "claude-code",
      id: "haiku",
      name: "Claude Haiku",
      note: "Quickest replies.",
      thinkingLevels: ["low", "medium", "high"],
    },
  ];
}

export function knownClaudeCodeModel(id: string | undefined): string | undefined {
  return claudeCodeModels().find((m) => m.id === id)?.id;
}

export async function claudeCodeProviderInfo(): Promise<ProviderInfo> {
  const claude = await claudeCodeStatus();
  const linked = isClaudeCodeLinked();
  const ready = linked && claude.installed && claude.signedIn;
  const appName = brandCopy().name;
  return {
    id: "claude-code",
    name: "Claude Code",
    product: "Claude",
    tagline: "Use your Claude plan through the Claude Code app on this computer.",
    routes: [
      {
        kind: "claude-code",
        label: "Your Claude plan",
        detail: claude.installed
          ? `Answers come from the official Claude Code app on this computer. You sign in on Claude's own page; ${appName} never sees your login.`
          : "Needs the Claude Code app, which was not found on this computer. Install it from claude.com/claude-code, then come back.",
        available: claude.installed,
      },
    ],
    installed: claude.installed,
    status: ready ? "ready" : "needs-setup",
    attention: linked && claude.installed && !claude.signedIn ? signInAttention("claude-code") : undefined,
    auth: ready ? "claude-code" : undefined,
    source: ready ? "Signed in to Claude Code" : undefined,
    signInLabel: "Sign in with Claude",
    billingNote: "Usage counts against your Claude plan, the same as using Claude Code yourself.",
    fasterModel: recommendedFasterModel("claude-code"),
    models: claudeCodeModels(),
  };
}

/** Both Mac and Linux use the official CLI's printed, provider-hosted manual-code flow. */
export function claudeSignInUrl(output: string): string | undefined {
  for (const match of output.matchAll(/https:\/\/[^\s"'<>\x1b]+(?=[\s"'<>\x1b])/g)) {
    // Recent CLIs print an opaque manual link with no named OAuth parameters.
    // Match the entire printed form, never an arbitrary query on this origin.
    if (/^https:\/\/claude\.ai\/oauth\/authorize\?z-[A-Za-z0-9_-]{43}$/.test(match[0])) return match[0];
    try {
      const url = new URL(match[0]);
      if (url.username || url.password || url.hash || url.searchParams.getAll("response_type").length !== 1 ||
          url.searchParams.get("response_type") !== "code" || url.searchParams.getAll("redirect_uri").length !== 1 ||
          url.searchParams.get("redirect_uri") !== "https://platform.claude.com/oauth/code/callback") continue;
      if ((url.origin === "https://claude.com" && url.pathname === "/cai/oauth/authorize") ||
          (url.origin === "https://claude.ai" && url.pathname === "/oauth/authorize")) return url.href;
    } catch { /* Wait for a complete URL from the CLI. */ }
  }
}

export async function startClaudeCodeSignIn(update: (patch: Partial<SignInState>) => void, signal: AbortSignal, ask: SignInPrompter): Promise<void> {
  const status = await claudeCodeStatus(true);
  signal.throwIfAborted();
  if (!status.installed) throw new Error("Claude Code is not installed on this computer. Install it from Anthropic, then try again.");
  if (status.signedIn) {
    return setClaudeCodeLinked(true);
  }

  const child = await spawnClaudeCodeAsync({ action: "login" });
  if (signal.aborted) { child.kill(); throw new Error("Sign-in was cancelled."); }
  await handleClaudeLogin(child, update, signal, ask);
  if (!(await claudeCodeStatus(true)).signedIn) throw new Error("Claude Code did not finish signing in.");
  signal.throwIfAborted();
  await setClaudeCodeLinked(true);
}

/** Transfer one reviewed browser answer to this login process. Only the trusted URL and prompt leave it. */
export function handleClaudeLogin(child: ChildProcess | BrokerChildHandle, update: (patch: Partial<SignInState>) => void, signal: AbortSignal, ask: SignInPrompter) {
  return new Promise<void>((resolve, reject) => {
    let output = "";
    let reportedUrl = false;
    let askedForCode = false;
    let finished = false;
    child.stdin?.on("error", () => undefined);

    const cancel = () => child.kill();
    signal.addEventListener("abort", cancel);
    const timeout = () => {
      finish(null);
      child.kill();
    };
    let timer = setTimeout(timeout, SIGN_IN_PAGE_TIMEOUT_MS);

    const onOutput = (chunk: Buffer) => {
      if (askedForCode || finished || signal.aborted) return;
      output = (output + chunk.toString()).slice(-32_768);
      if (!reportedUrl) {
        const url = claudeSignInUrl(output);
        if (url) {
          reportedUrl = true;
          update({ status: "waiting", url, instructions: "Finish signing in on Claude's page, then come back here." });
        }
      }
      if (reportedUrl && !askedForCode && /paste|enter (the )?code|authorization code/i.test(output)) {
        askedForCode = true;
        clearTimeout(timer);
        timer = setTimeout(timeout, SIGN_IN_WAIT_MS);
        output = "";
        void ask({ id: "", kind: "secret", message: "Paste the code from Claude’s sign-in page." }).then(answer => {
          if (finished || signal.aborted) return;
          const code = answer.trim();
          if (!code || code.length > 8192 || /[\x00-\x20\x7f]/.test(code)) { child.kill(); return; }
          clearTimeout(timer);
          timer = setTimeout(timeout, VERIFY_TIMEOUT_MS);
          update({ status: "finishing", url: undefined, instructions: undefined });
          child.stdin?.write(code + "\n");
        }).catch(() => { if (!finished) child.kill(); });
      }
    };
    child.stdout?.on("data", onOutput);
    child.stderr?.on("data", onOutput);

    const finish = (code: number | null) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      if (signal.aborted) return reject(new Error("Sign-in was cancelled."));
      if (code !== 0) return reject(new Error("Claude Code did not finish signing in."));
      resolve();
    };
    const lifecycle: EventEmitter = child;
    lifecycle.once("error", () => finish(null));
    lifecycle.once("close", (code: number | null) => finish(code));
  });
}

export async function signOutClaudeCode(): Promise<void> {
  await setClaudeCodeLinked(false);
  const status = await claudeCodeStatus();
  if (!status.installed) return;
  await exec({ action: "logout" }, { timeoutMs: 20_000 });
  await claudeCodeStatus(true);
}

const NOT_INSTALLED: VerifyResult = {
  ok: false,
  problem: "Claude Code is not installed on this computer.",
  hint: "Install Claude Code from Anthropic, sign in to it, then try again.",
};
const NOT_SIGNED_IN: VerifyResult = {
  ok: false,
  problem: "Claude Code is not signed in.",
  hint: "Sign in to Claude Code with your Claude account, then try again.",
};

export async function verifyClaudeCode(modelId: string | undefined): Promise<VerifyResult> {
  const status = await claudeCodeStatus(true);
  if (!status.installed) return NOT_INSTALLED;
  if (!status.signedIn) return NOT_SIGNED_IN;
  const models = claudeCodeModels();
  const model = models.find((m) => m.id === modelId);
  if (!model) return { ok: false, problem: "That model could not be found.", hint: "Pick a different model and try again." };
  const run = await exec({ action: "verify", model: model.id }, { timeoutMs: VERIFY_TIMEOUT_MS });
  const result = parseJsonObject(run.stdout.trim().split("\n").pop() ?? "");
  if (run.code === 0 && result && result.is_error !== true && typeof result.result === "string" && result.result.trim()) {
    await setClaudeCodeLinked(true);
    signInSettled("claude-code");
    return { ok: true, model };
  }
  const detail = tail((typeof result?.result === "string" && result.result) || run.stderr || run.stdout, 600) || undefined;
  if (run.timedOut) return { ok: false, problem: "Claude Code did not answer in time.", hint: "Check your internet connection and try again." };
  const kind = detail ? classifyFailure(detail) : "other";
  if (kind === "refused") {
    claudeCodeRefused("Claude Code is not signed in.");
    return NOT_SIGNED_IN;
  }
  if (kind === "unreachable") return { ok: false, problem: "Could not reach Claude.", hint: "Check your internet connection and try again." };
  if (detail && /limit|quota|overloaded|\b429\b|\b529\b/i.test(detail)) {
    return { ok: false, problem: "Your Claude plan cannot answer right now.", hint: "It may have reached a usage limit. Try again later, or pick a different model." };
  }
  return { ok: false, problem: "Claude Code returned an error.", hint: "Try again, or pick a different model." };
}
