import { createHash } from "node:crypto";
import type { LiveDesktopStall } from "../../shared/types.ts";
import type { GeminiLiveFunctionCall, GeminiLiveFunctionResponse } from "../broker/gemini-live-protocol.ts";
import { LIVE_DESKTOP_READ_TOOLS, type LiveDesktopToolExecOutcome } from "./live-stream-tools.ts";

// Scope these limits to a spoken instruction. A model can emit many turn boundaries
// and fresh snapshot IDs while pursuing the same instruction.
const MAX_TOOLS = 40;
const RETRY_HINT = "Do not retry the same operation. Try one different safe approach or tell the user exactly what is blocked.";
const MOVED_HINT = "The window keeps changing before you act. Call desktop_look, then act once on the current page or ask the user.";
const TAB_HINT = "You are revisiting tabs. Stop toggling. Use the source values already read and fresh destination field refs. If anything is missing, ask the user.";

function digest(text: string): string {
  // Discard page contents, field values and tab labels after comparison.
  return createHash("sha256").update(text).digest("hex");
}

function repeats(history: readonly string[], period: number, cycles: number): boolean {
  if (history.length < period * cycles) return false;
  for (let i = history.length - period * cycles; i < history.length - period; i++) {
    if (history[i] !== history[i + period]) return false;
  }
  return true;
}

export class LiveToolProgress {
  private calls = 0;
  private failures = 0;
  private moved = 0;
  private lateTurns = 0;
  private readonly tabs: string[] = [];
  private readonly clicks: string[] = [];
  private readonly reads: string[] = [];
  stalled?: LiveDesktopStall;

  /** Allow late provider messages after Resume, but bound a model that keeps retrying. */
  rejectLateCalls(calls: readonly GeminiLiveFunctionCall[], seen: Set<string>, cancelled: ReadonlySet<string>) {
    const responses: GeminiLiveFunctionResponse[] = [];
    for (const { id, name } of calls) {
      if (seen.has(id) || cancelled.has(id)) continue;
      seen.add(id);
      responses.push({ id, name, response: { ok: false, error: "Not run. Stop and wait for a new spoken instruction." } });
    }
    if (responses.length === 0) return;
    return { responses, pause: ++this.lateTurns % 3 === 0 };
  }

  private stop(reason: LiveDesktopStall): string {
    this.stalled = reason;
    return "Automation paused. Stop all tool calls. Wait for a new user instruction. Do not claim completion or retry earlier actions.";
  }

  /** Return a trusted instruction separately from untrusted tool output. */
  record(call: GeminiLiveFunctionCall, result: LiveDesktopToolExecOutcome): string | undefined {
    if (++this.calls >= MAX_TOOLS) return this.stop("steps");
    if (result.targetChanged) {
      // A page that moved on is normal while the user is also working. Only a run of them is a problem.
      if (++this.moved >= 6) return this.stop("errors");
      return this.moved >= 3 ? MOVED_HINT : undefined;
    }
    if (!result.ok) {
      // Successful inventory reads between failed attempts do not fix a blocked operation.
      if (++this.failures >= 3) return this.stop("errors");
      return this.failures === 2 ? RETRY_HINT : undefined;
    }
    if (!result.mutated) {
      // A look returns a new picture, not text, so equal text does not mean an equal screen.
      if (!LIVE_DESKTOP_READ_TOOLS.has(call.name) || call.name === "desktop_look") return;
      const stable = result.output.replace(/desktop-f[\da-f]{8}/gi, "desktop")
        .replace(/@[\w-]+:e(\d+)/g, "@ref:e$1").replace(/Snapshot: [\w-]+/g, "Snapshot");
      const key = digest(call.name + stable);
      this.reads.push(key);
      if (this.reads.length > 10) this.reads.shift();
      const count = this.reads.filter((id) => id === key).length;
      if (count >= 4) return this.stop("repetition");
      return count === 3 ? RETRY_HINT : undefined;
    }
    this.reads.length = this.moved = 0;
    if (result.tabSwitch) {
      const tab = digest(result.tabSwitch.trim().toLowerCase());
      this.tabs.push(tab);
      if (repeats(this.tabs, 1, 3) || repeats(this.tabs, 2, 2)) return this.stop("tabs");
      if (this.tabs.at(-3) === tab || this.tabs.at(-2) === tab) return TAB_HINT;
    } else if (call.name === "desktop_click") {
      // Coordinate tab clicks and other unlabelled UI loops do not have tab metadata.
      const { x, y, window_id } = call.args;
      const target = typeof x === "number" && typeof y === "number"
        ? [window_id, Math.round(x * 50), Math.round(y * 50)]
        : [window_id, result.summary.replace(/@[\w-]+:e/g, "@ref:e")];
      this.clicks.push(digest(JSON.stringify(target)));
      if (repeats(this.clicks, 1, 4) || repeats(this.clicks, 2, 3)) return this.stop("repetition");
      if (repeats(this.clicks, 1, 3) || repeats(this.clicks, 2, 2)) return RETRY_HINT;
    } else if (
      call.name === "desktop_type" ||
      call.name === "desktop_fill_fields" ||
      call.name === "desktop_select_cell" ||
      call.name === "desktop_act_batch"
    ) {
      this.failures = this.tabs.length = this.clicks.length = 0;
    }
  }
}
