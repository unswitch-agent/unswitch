// Runtime helpers for broker-spawned Claude Code CLI invocations and legacy cleanup.

import { rmSync } from "node:fs";
import { join } from "node:path";
import { BRAND } from "../../../shared/brand.ts";
import { type ClaudeInvocation } from "../../broker/claude-invocation.ts";
export { findBinary } from "../../broker/claude-invocation.ts";
import { type BrokerChildHandle, getBrokerClient } from "../../broker/client.ts";
import type { BlockedRequest } from "../../broker/protocol.ts";
import { MAX_STANDARD_BODY_BYTES } from "../../security/http-gateway.ts";
import { DATA_DIR } from "../../store/data-dir.ts";

export const MCP_SERVER = BRAND.id;
export const TOOL_PREFIX = `mcp__${MCP_SERVER}__`;

/** Removes private turn files written by releases before the broker owned CLI execution. */
export function clearRunFiles(): void {
  rmSync(join(DATA_DIR, "run"), { recursive: true, force: true });
}

/** Removes Claude Code's copies of every conversation this app had (on full reset). */
export async function forgetAllClaudeSessions(forgetKeys: boolean): Promise<void> {
  await getBrokerClient().call("claude.erase", { forgetKeys });
}

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  blocked?: BlockedRequest;
}

export function spawnClaudeCodeAsync(invocation: ClaudeInvocation): Promise<BrokerChildHandle> {
  return getBrokerClient().spawnSandboxed({ kind: "claude-code", invocation });
}

export function exec(
  invocation: ClaudeInvocation,
  options: { timeoutMs: number; input?: string; signal?: AbortSignal } = { timeoutMs: 15_000 },
): Promise<ExecResult> {
  options.signal?.throwIfAborted();
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    void spawnClaudeCodeAsync(invocation).then(
      (child) => {
        const cancel = () => { child.kill(); };
        const timer = setTimeout(() => {
          timedOut = true;
          child.kill();
        }, options.timeoutMs);
        const MAX_STDOUT_CHARS = MAX_STANDARD_BODY_BYTES;
        const MAX_STDERR_CHARS = 64 * 1024;
        child.stdout?.on("data", (d) => {
          if (stdout.length < MAX_STDOUT_CHARS) stdout += String(d).slice(0, MAX_STDOUT_CHARS - stdout.length);
        });
        child.stderr?.on("data", (d) => {
          stderr = (stderr + String(d)).slice(-MAX_STDERR_CHARS);
        });
        const events = child as NodeJS.EventEmitter;
        const cleanup = () => {
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", cancel);
        };
        events.on("error", (err: Error) => {
          cleanup();
          resolve({ code: null, stdout, stderr: stderr || err.message, timedOut });
        });
        events.on("close", (code: number | null) => {
          cleanup();
          resolve({ code, stdout, stderr, timedOut, blocked: child.blocked });
        });
        child.stdin?.on("error", () => undefined);
        if (options.signal?.aborted) { cancel(); return; }
        options.signal?.addEventListener("abort", cancel, { once: true });
        child.stdin?.end(options.input ?? "");
      },
      (err) => {
        resolve({ code: null, stdout, stderr: err instanceof Error ? err.message : String(err), timedOut });
      },
    );
  });
}

export const tail = (text: string, max = 2000) => (text.length > max ? text.slice(-max) : text).trim();

export function parseJsonObject(text: string): Record<string, any> | undefined {
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" ? value : undefined;
  } catch {
    return undefined;
  }
}
