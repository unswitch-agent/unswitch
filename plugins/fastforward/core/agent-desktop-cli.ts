import type { DesktopBatchAction, DesktopBatchResult } from "../../../server/broker/desktop-batch.ts";
import type { DesktopAuthority } from "../../../server/broker/desktop-authority.ts";
import { isDesktopScope } from "../../../server/broker/desktop-state.ts";
import { brandCopy, envName } from "../../../shared/brand.ts";
import { defaultAgentDesktopInstallCommand, detectHostPlatform } from "../../../shared/host-platform.ts";
import { type BrokerChildHandle, getBrokerClient, isBrokerActive } from "../../../server/broker/client.ts";
import type {
  WinCaptureWindowOptions,
  WinCaptureWindowResult,
  WinObservationWatchOptions,
  WinOverlayStateOptions,
} from "../../../server/broker/win-host-bridge.ts";
import { parseADResult, type ADResult, type AgentDesktopCheck } from "../../../server/desktop/agent-desktop-parse.ts";
import { parseLiveActionState, type LiveActionState } from "../../../server/desktop/live-action-state.ts";
export { parseADResult, scrubbedAgentDesktopEnv } from "../../../server/desktop/agent-desktop-parse.ts";
export type { ADNode, ADResult, AgentDesktopCheck, WindowBounds } from "../../../server/desktop/agent-desktop-parse.ts";

export async function beginDesktopScope(chatId: string, signal?: AbortSignal, observation = false, liveSessionId?: string): Promise<string> {
  return getBrokerClient().call<string>("agentDesktop.begin", { chatId, observation, liveSessionId }, { signal });
}

export async function eraseDesktopState(params: { scope?: string; chatKey?: string } = {}) {
  await getBrokerClient().call("agentDesktop.erase", params);
}

export async function runDesktopBatch(
  params: { scope: string; windowId: string; app?: string; actions: DesktopBatchAction[] },
  signal?: AbortSignal,
): Promise<DesktopBatchResult> {
  if (!isDesktopScope(params.scope)) throw new Error("Invalid desktop session.");
  return getBrokerClient().call<DesktopBatchResult>("agentDesktop.actBatch", params, { signal });
}

export async function readLiveActionState(params: { scope: string; windowId: string }, signal?: AbortSignal): Promise<LiveActionState | null> {
  return parseLiveActionState(await getBrokerClient().call<unknown>("agentDesktop.liveActionState", params, { signal }));
}

export type WinLiveWindowCapture = Awaited<ReturnType<DesktopAuthority["captureLiveWindow"]>>;

/** One password-masked picture of a selected Live window. The broker and launcher both recheck it. */
export async function captureWinLiveWindow(
  params: { scope: string; windowId: string; app: string; maxSide: number },
  signal?: AbortSignal,
): Promise<WinLiveWindowCapture> {
  return getBrokerClient().call<WinLiveWindowCapture>("agentDesktop.captureLiveWindow", params, { signal });
}

export async function captureWinWindow(opts: WinCaptureWindowOptions): Promise<WinCaptureWindowResult> {
  if (!isBrokerActive()) return { ok: false, reason: "broker-inactive" };
  return getBrokerClient().call<WinCaptureWindowResult>("agentDesktop.captureWindow", { ...opts });
}

export async function setWinObservationWatch(opts: WinObservationWatchOptions): Promise<boolean> {
  if (!isBrokerActive()) return false;
  const res = await getBrokerClient().call<{ ready?: boolean }>("agentDesktop.setObservationWatch", { ...opts });
  return res?.ready === true;
}

export async function setWinOverlayState(opts: WinOverlayStateOptions): Promise<boolean> {
  if (!isBrokerActive()) return false;
  const res = await getBrokerClient().call<{ rendered?: boolean }>("agentDesktop.setOverlay", { ...opts });
  return res?.rendered === true;
}

/** Sets Unswitch browser-window opacity on Windows & native Linux (Hyprland/Sway/X11) via the outside Vault Broker. */
export async function setDesktopWindowOpacity(opacity: number): Promise<boolean> {
  if (!isBrokerActive()) return false;
  const res = await getBrokerClient().call<{ applied?: boolean }>("agentDesktop.setWindowOpacity", { opacity });
  return res?.applied === true;
}

const MAX_AD_OUTPUT_BYTES = 16 * 1024 * 1024;
let brokerHelperPath: string | null = null;
export async function refreshDesktopLocation(): Promise<void> {
  try {
    brokerHelperPath = await getBrokerClient().call<string | null>("agentDesktop.location");
  } catch {
    // Fail closed to unavailable when the broker or Windows host bridge declines or cannot probe agent-desktop.
    brokerHelperPath = null;
  }
}

/** Runtime-side lookup returning the broker-verified `agent-desktop` location. */
export function locateAgentDesktop(): string | null {
  return brokerHelperPath;
}

/** Runs one `agent-desktop` CLI command via the outside Vault Broker with `--stdin` support and timeout enforcement. */
export function runADCommand(
  _binary: string,
  args: string[],
  opts: { scope?: string; sessionId?: string; commitToken?: string; allowSessionCommit?: boolean; stdinText?: string; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<ADResult> {
  const timeoutMs = opts.timeoutMs ?? 12_000;
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) return reject(new Error("Desktop action was stopped."));
    if (opts.scope !== undefined && !isDesktopScope(opts.scope)) return reject(new Error("Invalid desktop session."));

    const sessionEnv = opts.sessionId ? { AGENT_DESKTOP_SESSION: opts.sessionId } : undefined;

    let child: BrokerChildHandle | null = null;
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      fn();
    };

    const killChild = () => {
      const target = child;
      if (!target) return;
      try {
        target.kill("SIGTERM");
        setTimeout(() => {
          try {
            target.kill("SIGKILL");
          } catch {
            // Already exited.
          }
        }, 400).unref();
      } catch {
        // Ignore.
      }
    };

    const onAbort = () => {
      killChild();
      finish(() => reject(new Error("Desktop action was stopped.")));
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      killChild();
      finish(() =>
        resolve({
          ok: false,
          retrySafe: false,
          needsFreshSnapshot: false,
          errorCode: "TIMEOUT",
          error: { code: "TIMEOUT", message: `agent-desktop timed out after ${Math.round(timeoutMs / 1000)}s.` },
          rawStdout: stdout,
        }),
      );
    }, timeoutMs + (opts.scope ? 95_000 : 0));
    timer.unref();

    const attach = (spawned: BrokerChildHandle) => {
      child = spawned;
      if (settled || opts.signal?.aborted) {
        killChild();
        return;
      }
      child.stdout?.on("data", (d: Buffer | string) => {
        const chunk = typeof d === "string" ? d : d.toString("utf8");
        stdoutBytes += Buffer.byteLength(chunk, "utf8");
        if (stdoutBytes > MAX_AD_OUTPUT_BYTES) {
          killChild();
          finish(() =>
            resolve({
              ok: false,
              retrySafe: false,
              needsFreshSnapshot: false,
              errorCode: "OUTPUT_TOO_LARGE",
              error: { code: "OUTPUT_TOO_LARGE", message: "agent-desktop output exceeded the 16 MiB safety cap." },
              rawStdout: "",
            }),
          );
          return;
        }
        stdout += chunk;
      });
      child.stderr?.on("data", (d: Buffer | string) => {
        const chunk = typeof d === "string" ? d : d.toString("utf8");
        stderrBytes += Buffer.byteLength(chunk, "utf8");
        if (stderrBytes <= 64 * 1024) stderr += chunk;
      });
      const events = child as NodeJS.EventEmitter;
      events.on("error", (err: Error) => {
        finish(() =>
          resolve({
            ok: false,
            retrySafe: false,
            needsFreshSnapshot: false,
            errorCode: "SPAWN_ERROR",
            error: { code: "SPAWN_ERROR", message: err.message },
            rawStdout: stdout,
          }),
        );
      });
      events.on("close", (code: number | null) => {
        const res = parseADResult(stdout, code ?? 1);
        if (!res.ok && !res.error?.message && stderr.trim()) {
          res.error = { ...res.error, message: stderr.trim().slice(0, 300) };
        }
        finish(() => resolve(res));
      });
      child.stdin?.on("error", () => undefined);
      if (opts.stdinText !== undefined) {
        child.stdin?.end(opts.stdinText);
      } else {
        child.stdin?.end();
      }
    };

    void getBrokerClient()
      .spawnSandboxed(
        {
          kind: "computer-use",
          args,
          desktopScope: opts.scope,
          ...(opts.commitToken ? { commitToken: opts.commitToken } : {}),
          ...(opts.allowSessionCommit ? { allowSessionCommit: true } : {}),
          ...(sessionEnv ? { env: sessionEnv } : {}),
        },
        opts.signal,
      )
      .then(attach, (err) => {
        finish(() =>
          resolve({
            ok: false,
            retrySafe: false,
            needsFreshSnapshot: false,
            errorCode: "SPAWN_ERROR",
            error: { code: "SPAWN_ERROR", message: err instanceof Error ? err.message : String(err) },
            rawStdout: stdout,
          }),
        );
      });
  });
}

/** Runs launch self-check (`version` + `permissions`), separating binary presence from Accessibility consent. */
export async function checkAgentDesktop(opts: { runChecks?: boolean } = {}): Promise<AgentDesktopCheck> {
  await refreshDesktopLocation();
  const binary = locateAgentDesktop();
  const hostPlatform = detectHostPlatform();
  const installCommand = defaultAgentDesktopInstallCommand(hostPlatform);
  if (!binary) {
    return {
      available: false,
      installed: false,
      status: "not-installed",
      path: null,
      installCommand,
      detail: `agent-desktop CLI is not installed yet. Install it (${installCommand}) or set ${envName("AGENT_DESKTOP_PATH")} before starting ${brandCopy().name}.`,
    };
  }
  if (opts.runChecks === false) {
    return {
      available: false,
      installed: true,
      status: "needs-feature",
      path: binary,
      detail: "agent-desktop CLI is installed. Turn on Computer Use above to verify readiness.",
    };
  }
  const ver = await runADCommand(binary, ["version"], { timeoutMs: 8_000 }).catch(() => null);
  if (!ver?.ok) {
    return {
      available: false,
      installed: true,
      status: "error",
      path: binary,
      detail: ver?.error?.message ?? "agent-desktop did not respond to `version`.",
    };
  }
  const version = typeof ver.data?.version === "string" ? ver.data.version : undefined;
  const perms = await runADCommand(binary, ["permissions"], { timeoutMs: 6_000 }).catch(() => null);
  const accState = (perms?.data?.accessibility as { state?: string } | undefined)?.state;
  const scrState = (perms?.data?.screen_recording as { state?: string } | undefined)?.state;
  const accessibilityOk = accState ? accState === "granted" || accState === "not_required" : true;
  const screenRecordingOk = scrState ? scrState === "granted" || scrState === "not_required" : undefined;

  return {
    available: accessibilityOk,
    installed: true,
    status: accessibilityOk ? "ready" : "needs-accessibility",
    path: binary,
    version,
    accessibilityOk,
    screenRecordingOk,
    detail: !accessibilityOk
      ? hostPlatform === "darwin"
        ? "Installed, waiting for macOS Accessibility permission."
        : "Installed, waiting for desktop accessibility readiness."
      : `agent-desktop ${version ?? ""} is ready.`.trim(),
  };
}
