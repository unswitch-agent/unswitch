import { withProviderDispatch } from "../../broker/client.ts";
// Streaming chat turn runner and single-shot completion via the local Claude Code CLI.

import { randomBytes, randomUUID } from "node:crypto";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { brandCopy } from "../../../shared/brand.ts";
import { messagePlainText } from "../../../shared/chat.ts";
import { clampEffortForModel, DEFAULT_THINKING_EFFORT, type ChatMessage, type ThinkingEffort } from "../../../shared/types.ts";
import type { BrokerChildHandle } from "../../broker/client.ts";
import type { BlockedRequest } from "../../broker/protocol.ts";
import { getModelProvider, type ModelProviderAdapter, type CompleteOptions, type TurnRequest, type TurnResult, type TurnRunnerContext } from "../../core/providers.ts";
import { abortableDelay } from "../../core/delay.ts";
import { attachJsonLineReader } from "../../workers/framing.mjs";
import { save } from "../../store/db.ts";
import { turnPrompt } from "../prompt.ts";
import { friendlyRunError } from "../errors.ts";
import { classifyFailure, ensureSignedIn, RETRY_AFTER_MS, worthRetrying } from "../renewal.ts";
import { claudeCliText, type ModelPromptPart, type RunSession, type SystemPromptSection } from "../session.ts";
import { claudeCodeModels, claudeCodeRefused, claudeCodeStatus, isClaudeCodeLinked, knownClaudeCodeModel } from "./auth.ts";
import { exec, MCP_SERVER, parseJsonObject, spawnClaudeCodeAsync, tail, TOOL_PREFIX } from "./cli.ts";
import { claudeToolDefinitions, registerActiveRun, unregisterActiveRun } from "./mcp-server.ts";

export interface ClaudeCodeTurn {
  prompt: string;
  systemPrompt: string;
  turnContextSections?: readonly SystemPromptSection[];
  modelId: string;
  thinkingEffort?: ThinkingEffort;
}

/** Unswitch stopped the request itself. The CLI calls that a failed sign-in, so its own words are not used. */
function stoppedLocally(blocked: BlockedRequest) {
  return { failure: `${brandCopy().name} stopped this request before it left this computer.`,
    diagnostics: { reasonCategory: "local_refusal", errorType: blocked.kind } } satisfies TurnResult;
}

/** One plain question and answer, with no tools and no saved session. Used by the note-taker and plugins. */
// Claude expands whitespace-delimited file mentions before it evaluates its tool policy.
const cliText = claudeCliText;

export async function completeClaudeCode(modelId: string, systemPrompt: string, prompt: string, options?: CompleteOptions): Promise<string> {
  if (options?.images?.length) throw new Error("This model accepts text only.");
  if (!isClaudeCodeLinked()) throw new Error("Claude Code is not available.");
  await ensureSignedIn("claude-code");
  const status = await claudeCodeStatus();
  options?.signal?.throwIfAborted();
  if (!isClaudeCodeLinked() || !status.installed || !status.signedIn) throw new Error("Claude Code is not available.");
  const model = knownClaudeCodeModel(modelId);
  if (!model) throw new Error("That is not a Claude model this app offers.");
  const run = await exec({ action: "complete", model, system: systemPrompt }, { timeoutMs: 90_000, input: cliText(prompt), signal: options?.signal });
  options?.signal?.throwIfAborted();
  const trimmedOut = run.stdout.trim();
  const result = parseJsonObject(trimmedOut) ?? parseJsonObject(trimmedOut.split("\n").pop() ?? "");
  if (run.code === 0 && result && result.is_error !== true && typeof result.result === "string") return result.result;
  if (run.timedOut) throw new Error("Claude Code timed out before answering. Try again.");
  if (run.blocked) {
    const { failure, diagnostics } = stoppedLocally(run.blocked);
    const { title, detail } = friendlyRunError("Claude Code", failure, diagnostics);
    throw new Error(`${title}: ${detail}`);
  }
  const detail = tail((typeof result?.result === "string" && result.result) || run.stderr, 400);
  if (detail && classifyFailure(detail) === "refused") throw claudeCodeRefused(detail);
  if (detail) {
    const friendly = friendlyRunError("Claude Code", detail);
    throw new Error(friendly.detail ? `${friendly.title}: ${friendly.detail}` : friendly.title);
  }
  throw new Error("Claude Code did not answer.");
}

function newestUserIndex(list: ChatMessage[]): number {
  for (let i = list.length - 1; i >= 0; i--) if (list[i].role === "user") return i;
  return -1;
}

function buildPrompt(session: RunSession, turn: ClaudeCodeTurn): ModelPromptPart[] {
  const newest = newestUserIndex(session.list);
  const prompt = turn.prompt.trim() || (newest >= 0 && messagePlainText(session.list[newest]).trim()) || "Please continue.";
  const earlier = session.list.slice(0, newest < 0 ? undefined : newest).filter(m => m.id !== session.current.id);
  const history: ModelPromptPart[][] = [];
  let budget = 24_000;
  for (const message of earlier.slice(-30).reverse()) {
    if (budget <= 0) break;
    const line: ModelPromptPart[] = [{ text: message.role === "user" ? "User: " : "Assistant: " }];
    for (const part of message.parts ?? []) {
      if (part.type !== "activity" || !part.trace?.sharedWithModel || !part.trace.result) continue;
      line.push({ text: (line.length > 1 ? "\n" : "") + "Tool " + part.tool + ": " }, { tool: part.tool, text: part.trace.result });
    }
    const prose = messagePlainText(message).trim();
    if (prose) {
      if (line.length > 1) line.push({ text: "\n" });
      line.push({ text: prose, historyRole: message.role === "user" ? "user" : "assistant" });
    }
    if (line.length === 1) continue;
    const clipped: ModelPromptPart[] = [];
    for (const part of line) {
      if (budget <= 0) break;
      const text = part.text.slice(0, budget);
      clipped.push({
        text,
        tool: text === part.text ? part.tool : undefined,
        historyRole: text === part.text ? part.historyRole : undefined,
      });
      budget -= text.length;
    }
    history.unshift(clipped);
  }
  const said: ModelPromptPart[] = session.skillParts(prompt) ?? [{ text: cliText(prompt) }];
  const userParts: ModelPromptPart[] = turn.turnContextSections?.length
    ? [
        { text: "<turn-context>\n" },
        ...turn.turnContextSections.flatMap((section, idx): ModelPromptPart[] => [
          ...(idx > 0 ? [{ text: "\n\n" }] : []),
          { text: cliText(section.text), ...(section.source ? { sectionSource: section.source } : {}) },
        ]),
        { text: "\n</turn-context>\n\n" },
        ...said,
      ]
    : said;
  if (!history.length) return userParts;
  return [{ text: "Earlier in this conversation, for context:" },
    ...history.flatMap(line => [{ text: "\n\n" }, ...line]),
    { text: "\n\nThe user now says:\n\n" }, ...userParts].map(part => ({ ...part, text: cliText(part.text) }));
}

interface Attempt {
  failure?: string;
  diagnostics?: TurnResult["diagnostics"];
  signedOut?: boolean;
  /** The request never got through, so sending it once more is safe. */
  retryable?: boolean;
  browserProvider?: ModelProviderAdapter;
}

const TURN_INACTIVITY_TIMEOUT_MS = 5 * 60_000;

async function runOnce(
  session: RunSession,
  turn: ClaudeCodeTurn,
  refreshTools?: () => Promise<void>,
): Promise<Attempt> {
  const abort = new AbortController();
  session.onStop(() => abort.abort());
  const parts = buildPrompt(session, turn);
  const outgoing = { systemPrompt: turn.systemPrompt, prompt: parts.map(part => part.text).join(""), tools: claudeToolDefinitions(session) };
  const blocked = await session.reviewModelDisclosure(outgoing, abort.signal, false, undefined, parts);
  if (blocked || abort.signal.aborted) return { failure: blocked ?? "Stopped." };
  const authToken = randomBytes(32).toString("hex");
  const readyApps = new Set(session.state.connections.filter((c) => c.state === "ready").map((c) => c.app));
  let activeMcpCalls = 0;
  let bumpInactivity = () => {};
  const appName = brandCopy().name;
  const ours = new Set(outgoing.tools.map(({ name }) => `${TOOL_PREFIX}${name}`));
  const allowed = new Set<string>(ours);
  const freshId = randomUUID();
  const model = knownClaudeCodeModel(turn.modelId);
  if (!model) {
    return Promise.resolve({ failure: "That Claude model is not available here. Pick another model for this chat." });
  }
  const effort = turn.thinkingEffort && turn.thinkingEffort !== "off" ? turn.thinkingEffort : undefined;

  return withProviderDispatch(session.modelDestinationCheck(), abort.signal, () => new Promise<Attempt>((resolve) => {
    let settled = false;
    let stderr = "";
    let initOk = false;
    let sawPartials = false;
    let failure: string | undefined;
    let localFailure: string | undefined;
    let gotResult = false;
    let child: BrokerChildHandle | null = null;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;

    const clearIdle = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };

    const done = (attempt: Attempt) => {
      if (settled) return;
      settled = true;
      clearIdle();
      abort.abort();
      unregisterActiveRun(authToken);
      resolve(session.stopped ? {} : attempt);
    };
    const startFailed = (error: string) => done({ failure: `Claude Code could not be started. ${error}`, retryable: worthRetrying(error) });

    registerActiveRun(authToken, {
      session, abort, queue: Promise.resolve(), calls: new Map(), readyApps,
      reviewedTools: JSON.stringify(outgoing.tools), refreshTools,
      onToolActivity: (phase) => {
        if (phase === "start") activeMcpCalls++;
        else activeMcpCalls = Math.max(0, activeMcpCalls - 1);
        bumpInactivity();
      },
      onBrowserStart: async (sessionActive, signal) => {
        const browserProvider = await session.offerBrowserModelSwitch(sessionActive, signal, async target => {
          const provider = getModelProvider(target.provider);
          if (!provider) throw new Error("The offered model is unavailable.");
          await ensureSignedIn(provider.id);
          return provider;
        });
        if (!browserProvider) return false;
        // Revoke the old tool bridge before releasing its queued calls or starting Helium.
        done({ browserProvider });
        child?.kill();
        return true;
      },
    });

    const failClosed = (message: string) => {
      localFailure = failure = message;
      child?.kill();
    };

    bumpInactivity = () => {
      clearIdle();
      if (settled || activeMcpCalls > 0) return;
      idleTimer = setTimeout(() => {
        if (!settled && activeMcpCalls === 0) {
          failClosed("Claude Code stopped responding, so the run was stopped.");
        }
      }, TURN_INACTIVITY_TIMEOUT_MS);
      idleTimer.unref();
    };
    bumpInactivity();

    session.onStop(() => child?.kill());

    void spawnClaudeCodeAsync({
      action: "turn", model, system: outgoing.systemPrompt, tools: outgoing.tools.map(t => t.name),
      bridgeToken: authToken, session: freshId, effort,
    }).then(
      (spawned) => {
        child = spawned;
        if (session.stopped || settled) {
          child.kill();
          done({});
          return;
        }
        child.stderr?.on("data", (d) => {
          bumpInactivity();
          stderr = tail(stderr + d.toString());
        });
        child.stdin?.on("error", () => undefined);
        child.stdin?.end(outgoing.prompt);

        attachJsonLineReader(child.stdout!, (line) => {
          bumpInactivity();
          if (settled || failure || !line.trim()) return;
          const event = parseJsonObject(line);
          if (!event) return;

          if (event.type === "system" && event.subtype === "init") {
            const tools: unknown[] = Array.isArray(event.tools) ? event.tools : [];
            // Validate against the live refreshed session tool set as well as the initial spawn snapshot (`F200`).
            const liveAllowed = new Set<string>([
              ...allowed,
              ...Array.from(session.modelSpecs.keys(), (name) => `${TOOL_PREFIX}${name}`),
            ]);
            const foreign = tools.filter((t) => typeof t !== "string" || !liveAllowed.has(t));
            if (foreign.length) {
              return failClosed(`Claude Code started with tools that ${appName} did not provide, so the run was stopped.`);
            }
            const servers: any[] = Array.isArray(event.mcp_servers) ? event.mcp_servers : [];
            if (servers.some((s) => s?.name !== MCP_SERVER)) {
              return failClosed("Claude Code started with other tool servers attached, so the run was stopped.");
            }
            if (liveAllowed.size && servers.find((s) => s?.name === MCP_SERVER)?.status !== "connected") {
              return failClosed(`Claude Code could not reach ${appName}'s tools. Try again.`);
            }
            initOk = true;
            if (event.session_id !== freshId) return failClosed("Claude Code returned a different session identifier.");
            return;
          }

          if (event.type === "result") {
            gotResult = true;
            if (event.is_error === true || (typeof event.subtype === "string" && event.subtype !== "success")) {
              failure =
                typeof event.result === "string" && event.result
                  ? event.result
                  : Array.isArray(event.errors)
                    ? event.errors.join("; ")
                    : String(event.subtype ?? "The request failed.");
            }
            return;
          }

          if (!initOk) {
            if (event.type === "stream_event" || event.type === "assistant") {
              failClosed("Claude Code answered before confirming its tools, so the run was stopped.");
            }
            return;
          }
          if (event.parent_tool_use_id) return;

          if (event.type === "stream_event") {
            sawPartials = true;
            const inner = event.event;
            if (inner?.type === "message_start") {
              session.endText();
              session.endThinking();
            } else if (inner?.type === "content_block_start" && inner.content_block?.type === "thinking") {
              session.endText();
              session.endThinking();
            } else if (inner?.type === "content_block_delta" && inner.delta?.type === "thinking_delta" && typeof inner.delta.thinking === "string") {
              session.thinkingDelta(inner.delta.thinking);
            } else if (inner?.type === "content_block_stop") {
              session.endThinking();
            } else if (inner?.type === "content_block_delta" && inner.delta?.type === "text_delta" && typeof inner.delta.text === "string") {
              session.endThinking();
              session.textDelta(inner.delta.text);
            }
            return;
          }
          if (event.type === "assistant") {
            if (event.message?.model === "<synthetic>" || event.is_api_error_message === true) return;
            const blocks = Array.isArray(event.message?.content) ? event.message.content : [];
            if (!sawPartials) {
              for (const block of blocks) {
                if (block?.type === "thinking" && typeof block.thinking === "string") {
                  session.thinkingDelta(block.thinking);
                  session.endThinking();
                } else if (block?.type === "text" && typeof block.text === "string") {
                  session.textDelta(block.text);
                }
              }
              session.endThinking();
              session.endText();
            }
            return;
          }
          if (event.type === "user") {
            session.endThinking();
            session.endText();
          }
        }, {
          onOverflow: () => failClosed("Claude Code sent an oversized output frame, so the run was stopped."),
        });

        const events = child as NodeJS.EventEmitter;
        events.on("error", (err: Error) => startFailed(err.message));
        events.on("close", (code: number | null) => {
          if (session.stopped) return done({});
          const problem = failure ?? (code !== 0 || !gotResult ? stderr || "Claude Code stopped unexpectedly." : undefined);
          if (!problem && initOk) return done({});
          if (localFailure) return done({ failure: localFailure });
          if (child?.blocked) {
            session.credentialPlace = child.blocked.place;
            return done(stoppedLocally(child.blocked));
          }
          const everything = `${problem}\n${stderr}`;
          if (classifyFailure(everything) === "refused") return done({ signedOut: true, failure: "Claude Code is not signed in." });
          if (/unknown option.*--effort|unrecognized.*--effort/i.test(everything)) return done({ failure: "Unknown option --effort" });
          if (worthRetrying(everything)) {
            return done({ failure: "Claude Code could not connect to the provider.", diagnostics: { reasonCategory: "network" }, retryable: true });
          }
          done({ failure: "Claude Code could not complete this turn." });
        });
      },
      (err) => {
        startFailed(err instanceof Error ? err.message : String(err));
      },
    );
  }));
}

export async function runClaudeCode(session: RunSession, turn: ClaudeCodeTurn, refreshTools?: () => Promise<void>): Promise<Attempt> {
  if (!isClaudeCodeLinked()) return { failure: "Claude Code is not connected. Connect Claude Code in Settings, then try again." };
  await ensureSignedIn("claude-code");
  let status = await claudeCodeStatus();
  if (!status.signedIn) status = await claudeCodeStatus(true);
  if (!isClaudeCodeLinked()) return { failure: "Claude Code is not connected. Connect Claude Code in Settings, then try again." };
  if (!status.installed) return { failure: "Claude Code is not installed on this computer." };
  if (!status.signedIn) return { failure: "Claude Code is not signed in. Sign in to Claude Code with your Claude account, then try again." };

  let activeTurn = turn;
  let attempt = await runOnce(session, activeTurn, refreshTools);
  if (attempt.failure && activeTurn.thinkingEffort && /unknown option.*--effort|unrecognized.*--effort/i.test(attempt.failure)) {
    activeTurn = { ...activeTurn, thinkingEffort: undefined };
    attempt = await runOnce(session, activeTurn, refreshTools);
  }
  const untouched = !(session.current.parts ?? []).some(part => part.type !== "approval" && part.type !== "thinking");
  if (attempt.retryable && !session.stopped && untouched) {
    const cancel = new AbortController();
    const pollStop = setInterval(() => {
      if (session.stopped) cancel.abort();
    }, 100);
    pollStop.unref?.();
    try {
      await abortableDelay(RETRY_AFTER_MS, cancel.signal);
    } catch {
      return {};
    } finally {
      clearInterval(pollStop);
    }
    if (session.stopped) return {};
    attempt = await runOnce(session, activeTurn, refreshTools);
  }
  if (session.stopped) return {};
  if (attempt.signedOut) throw claudeCodeRefused(attempt.failure ?? "Claude Code is not signed in.");
  return attempt;
}

export async function runClaudeCodeTurn(ctx: TurnRunnerContext, mode: TurnRequest, modelId: string): Promise<TurnResult> {
  const session = ctx.session as RunSession;
  session.assertHistoryCurrent();
  const { state, chat } = session;
  const transcript = ((state.transcripts[chat.id] ??= []) as AgentMessage[]).filter((m) => m.role !== "system");
  if (mode.type === "prompt") transcript.push({ role: "user", content: mode.content, timestamp: Date.now() });
  state.transcripts[chat.id] = transcript;

  if (!isClaudeCodeLinked()) return { failure: null, noModel: true };
  const status = await claudeCodeStatus();
  if (!isClaudeCodeLinked() || !status.installed || !status.signedIn) return { failure: null, noModel: true };

  const desiredEffort = chat.thinkingEffort ?? state.settings.defaultThinkingEffort ?? DEFAULT_THINKING_EFFORT;
  const supported = claudeCodeModels().find((m) => m.id === modelId)?.thinkingLevels;
  const thinkingEffort = clampEffortForModel(desiredEffort, supported);

  const bundled = await turnPrompt(session, mode.request, mode.voice, undefined, mode);
  const originalReply = session.current;
  const result = await runClaudeCode(session, {
    prompt: mode.content,
    systemPrompt: bundled.systemPrompt,
    turnContextSections: bundled.turnContextSections,
    modelId,
    thinkingEffort,
  }, ctx.refreshTools);
  if (result.browserProvider && !session.stopped) {
    // The original request is already in the transcript. Only send step names and statuses
    // from the CLI, never its arguments, unreviewed results, or hidden conversation.
    const browserProgress = (originalReply.parts ?? []).flatMap(part =>
      part.type === "activity" && /^[\w.-]{1,128}$/.test(part.tool) ? [{ tool: part.tool, status: part.status }] : []);
    return result.browserProvider.runTurn(ctx, { ...mode, type: "continue", content: "", browserProgress }, session.info.id);
  }
  const said = session.spokenText();
  if (!result.failure && !session.stopped) {
    if (mode.type === "prompt" && mode.content.trim()) session.recordModelHistoryText("user", mode.content);
    if (said.trim()) session.recordModelHistoryText("assistant", said);
  }
  if (said.trim()) transcript.push(fauxAssistantMessage(said));
  save();
  return { failure: result.failure ?? null, diagnostics: result.diagnostics };
}
