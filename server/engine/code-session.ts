// A private executable workspace lasts for one chat turn. The worker may request
// HTTP only through this session's normal tool review, including nested voice review.
import { randomUUID } from "node:crypto";
import { obj, str } from "@earendil-works/pi-schema";
import { guestWorker } from "./guest-session.ts";
import { getBrokerClient } from "../broker/client.ts";
import type { ToolOutcome, ToolSpec } from "../core/tools.ts";
import { attachJsonLineReader, encodeJsonLine } from "../workers/framing.mjs";
import { RunMount } from "../files/run-mount.ts";
import { registryPackages } from "../security/registry-packages.ts";
import { wrapUntrusted } from "../security/untrusted-text.ts";
import type { RunSession } from "./session.ts";

const MAX_HTTP_EFFECTS_PER_INVOCATION = 32;
const MAX_HTTP_EFFECTS_PER_TURN = 64;
const MAX_CODE_STREAM_CHARS = 64 * 1024;

function clipStream(text: string): { value: string; truncated: boolean } {
  if (text.length <= MAX_CODE_STREAM_CHARS) return { value: text, truncated: false };
  return { value: text.slice(0, MAX_CODE_STREAM_CHARS), truncated: true };
}

export async function codeSession(session: RunSession) {
  let codeReady = false;
  try {
    codeReady = await getBrokerClient().call<boolean>(
      "sandbox.codeStatus",
      {},
      { signal: AbortSignal.any([session.stopSignal, AbortSignal.timeout(10_000)]) },
    );
  } catch {
    return;
  }
  if (!codeReady) return;
  let child: Awaited<ReturnType<typeof guestWorker>> | undefined;
  let opening: Promise<void> | undefined;
  let stopped = false;
  const cancel = new AbortController();
  const mount = new RunMount(session);
  let lastEffect = 0;
  let httpEffectsInTurn = 0;
  let httpEffectsInInvocation = 0;
  let activeEffects = 0;
  let onEffectStart: (() => void) | undefined;
  let onEffectEnd: (() => void) | undefined;
  let invocation: AbortController | undefined;
  let pending: { resolve: (result: ToolOutcome) => void; reject: (err: Error) => void } | undefined;
  const close = () => {
    stopped = true;
    cancel.abort();
    child?.kill();
    pending?.reject(new Error("The code sandbox closed."));
    pending = undefined;
  };
  session.onStop(close);

  async function open() {
    child = await guestWorker(session, "C");
    if (stopped || session.stopped) { close(); throw new Error("Stopped."); }
    const active = child;
    const http = registryPackages(async (request, signal) => {
      const result = await session.callTool(randomUUID(), "web_request", request, signal);
      return result.httpResponse ?? { status: 403, contentType: "text/plain", body: result.text };
    });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => fail(), 10_000);
      let ready = false;
      const fail = () => {
        clearTimeout(timer);
        close();
        reject(new Error("Native code sandbox could not start or lost its run channel."));
      };
      active.once("close", fail);
      active.once("error", fail);
      attachJsonLineReader(active.stdout, line => {
        try {
          const frame = JSON.parse(line);
          if (!ready && frame.op === "ready") {
            ready = true; clearTimeout(timer); resolve(); return;
          }
          if (!ready || !pending || !invocation) return fail();
          if (frame.op === "effect") {
            const { id, effect, payload } = frame;
            if (!Number.isSafeInteger(id) || id <= lastEffect || !payload || typeof payload !== "object" ||
                Array.isArray(payload) || (effect !== "file" && effect !== "http")) return fail();
            lastEffect = id;
            const signal = AbortSignal.any([cancel.signal, invocation.signal]);
            if (effect === "http") {
              if (++httpEffectsInInvocation > MAX_HTTP_EFFECTS_PER_INVOCATION || ++httpEffectsInTurn > MAX_HTTP_EFFECTS_PER_TURN) {
                if (!signal.aborted) {
                  active.stdin.write(encodeJsonLine({
                    op: "reply",
                    id,
                    value: { status: 429, contentType: "text/plain", body: "Too many HTTP requests in this code run." },
                  }));
                }
                return;
              }
            }
            if (++activeEffects === 1) onEffectStart?.();
            const response = effect === "file" ? mount.reply(payload, signal) :
              http(payload, signal).then(value => ({ value }), () => ({ errno: 13 }));
            void response.then(reply => {
              if (!signal.aborted) active.stdin.write(encodeJsonLine({ op: "reply", id, ...reply }));
            }).catch(fail).finally(() => {
              if (--activeEffects === 0) onEffectEnd?.();
            });
            return;
          }
          if (frame.op !== "exit" || typeof frame.stdout !== "string" || typeof frame.stderr !== "string"
            || !(frame.code === null || Number.isInteger(frame.code)) || !(frame.signal === null || typeof frame.signal === "string")) return fail();
          invocation?.abort();
          const done = pending;
          pending = undefined;
          const stdout = clipStream(frame.stdout);
          const stderr = clipStream(frame.stderr);
          const serialized = JSON.stringify({
            stdout: stdout.value,
            stderr: stderr.value,
            exitCode: frame.code,
            signal: frame.signal,
            ...(stdout.truncated || stderr.truncated ? { truncated: true } : {}),
          });
          done.resolve({
            text: wrapUntrusted("code-workspace", serialized, "sandboxed code output"),
            summary: frame.signal ? "Stopped by " + frame.signal : "Exit " + frame.code,
          });
        } catch { fail(); }
      }, { maxFrameBytes: 8 * 1024 * 1024, onOverflow: fail });
    });
  }

  const tool: ToolSpec = {
    name: "run_code", scheduledConnector: "run_code", label: "Run sandboxed code", live: true,
    readsPrivateData: false,
    readsUntrustedExternal: true,
    description: "Write and execute shell scripts, Python, Node or compiled native programs in a private Linux workspace. Files in /work persist for this turn. Shared folders appear under /shared by grant ID. Changes there use the user's file permissions. HTTP and HTTPS requests use the run's policy proxy.",
    parameters: obj({ script: str({ description: "Shell script to execute in the private workspace." }) }),
    running: () => "Running code in the private workspace",
    run: async (args, _ctx, signal) => {
      if (typeof args.script !== "string" || !args.script || Buffer.byteLength(args.script) > 128 * 1024 || args.script.includes("\0")) throw new Error("Invalid sandbox script.");
      if (stopped || session.stopped) throw new Error("Stopped.");
      signal?.throwIfAborted();
      const RUN_TIMEOUT_MS = 5 * 60_000;
      const aborted = () => close();
      signal?.addEventListener("abort", aborted, { once: true });
      let runTimer: ReturnType<typeof setTimeout> | undefined;
      let remainingMs = RUN_TIMEOUT_MS;
      let runningSince = 0;
      const clearRunTimer = () => {
        if (runTimer) {
          clearTimeout(runTimer);
          runTimer = undefined;
        }
      };
      const startRunTimer = () => {
        clearRunTimer();
        if (!pending || stopped || remainingMs <= 0) return;
        runningSince = Date.now();
        runTimer = setTimeout(() => {
          const activePending = pending;
          pending = undefined;
          invocation?.abort();
          close();
          activePending?.reject(new Error("The code sandbox timed out after 5 minutes."));
        }, remainingMs);
        runTimer.unref();
      };
      const pauseRunTimer = () => {
        if (!runTimer) return;
        remainingMs = Math.max(1, remainingMs - (Date.now() - runningSince));
        clearRunTimer();
      };
      try {
        await (opening ??= open().catch(error => { close(); throw error; }));
        if (!child || stopped || pending) throw new Error("The code workspace is unavailable.");
        return await new Promise<ToolOutcome>((resolve, reject) => {
          httpEffectsInInvocation = 0;
          activeEffects = 0;
          invocation = new AbortController();
          pending = { resolve, reject };
          onEffectStart = pauseRunTimer;
          onEffectEnd = startRunTimer;
          startRunTimer();
          child!.stdin.write(encodeJsonLine({ op: "exec", script: args.script }));
        });
      } finally {
        clearRunTimer();
        onEffectStart = undefined;
        onEffectEnd = undefined;
        signal?.removeEventListener("abort", aborted);
      }
    },
  };
  return { tool, close };
}
