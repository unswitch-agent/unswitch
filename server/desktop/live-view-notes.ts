import { describeLiveView, sameLiveView, type LiveFrameLoop, type LiveView } from "./live-frames.ts";
import type { LiveDesktopToolExecOutcome } from "./live-stream-tools.ts";

// One discarded capture is normal. Only a lasting gap is worth telling the model about.
const VIEW_GAP_MS = 3_000;
const VIEW_NOTE_INTERVAL_MS = 5_000;
// A note sent while the model works out its reply could cut that reply off.
const VIEW_NOTE_QUIET_MS = 4_000;

/**
 * Keeps track of what the model was last told about the live picture. Between replies it returns a
 * note when the picture moves to another window or stops. During a turn, tool results say it instead.
 */
export class LiveViewNotes {
  replying = false;
  private spokeAt?: number;
  private gapAt?: number;
  private told?: LiveView;
  private toldAt?: number;

  /** The user spoke, so a reply is on its way. */
  heard(): void {
    this.spokeAt = Date.now();
  }

  /** The note to send for this picture, or undefined when nothing new should be said now. Text is untrusted. */
  next(view: LiveView, quiet: boolean): string | undefined {
    const now = Date.now();
    this.gapAt = view.paused === undefined ? undefined : this.gapAt ?? now;
    if (
      !quiet || this.replying ||
      (this.spokeAt !== undefined && now - this.spokeAt < VIEW_NOTE_QUIET_MS) ||
      (this.gapAt !== undefined && now - this.gapAt < VIEW_GAP_MS) ||
      (this.toldAt !== undefined && now - this.toldAt < VIEW_NOTE_INTERVAL_MS) ||
      (this.told && sameLiveView(this.told, view))
    ) return undefined;
    return this.tell(view);
  }

  /** Answers desktop_look with the next picture the model receives. Text is untrusted. */
  async look(frames: LiveFrameLoop | undefined, aimed: boolean, signal: AbortSignal): Promise<LiveDesktopToolExecOutcome> {
    if (!aimed || !frames) {
      return {
        ok: false, isError: true, issue: "unavailable", summary: "Window not available",
        output: "Choose a window from desktop_list_windows, or omit window_id to follow the user.",
      };
    }
    const view = await frames.look(signal);
    signal.throwIfAborted();
    if (view.paused !== undefined) {
      // A protected tab pauses its pixels. It does not revoke the browser's tab strip.
      const issue = view.paused === "unswitch_window" || view.paused === "blocked_app" ? "protected" :
        view.paused === "unselected_app" ? "unselected" :
        view.paused === "accessibility_permission" ? "accessibility" :
        view.paused === "screen_recording_permission" ? "screenRecording" : "unavailable";
      return { ok: false, isError: true, issue, output: this.tell(view), summary: "No picture available" };
    }
    return { ok: true, output: this.tell(view), summary: "Looked at the screen" };
  }

  private tell(view: LiveView): string {
    this.told = view;
    this.toldAt = Date.now();
    return describeLiveView(view);
  }
}
