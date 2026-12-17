import { liveWindowAllowed } from "../broker/gemini-live-protocol.ts";
import { ownPorts } from "../../shared/brand.ts";
import {
  cleanText, isBlockedAppName, isBlockedBundleId, isBrowserApp, isUnswitchWindowTitle, scrubCardNumbers,
} from "./guardrails.ts";
import type { LiveDesktopBrokerBridge, LiveDesktopCapturedFrame, LiveDesktopRuntimeHooks } from "./live-stream-tools.ts";
import { recordDesktopStepTiming } from "./telemetry.ts";
import { sameWindowDocument } from "./window-title.ts";

const OWN_PORTS = ownPorts();

interface FrameSource {
  chatId: string;
  sessionId: string;
  selectedApps: readonly string[];
  windowIds?: readonly string[];
  selectedAppsLower: ReadonlySet<string>;
  signal: AbortSignal;
  hooks: LiveDesktopRuntimeHooks;
  broker: LiveDesktopBrokerBridge;
  intervalMs: number;
  canStream: () => boolean;
  onStatus: (reason?: string) => void;
  onView: (view: LiveView) => void;
}

/** What the model can currently see: the window in the last accepted frame, or why there is no picture. */
export type LiveView =
  | { app: string; title: string; inFront?: boolean; paused?: undefined }
  | { paused: string };

const LOOK_TIMEOUT_MS = 6_000;
const PASSWORD_GAP = "the password check could not be completed for this window";
const NO_PICTURE: Record<string, string> = {
  secure_input: PASSWORD_GAP,
  redaction_unverified: PASSWORD_GAP,
  unselected_app: "the user is not in a selected app",
  unswitch_window: "Unswitch is in front",
  blocked_app: "that app is blocked",
  screen_recording_permission: "macOS Screen Recording permission is missing",
  accessibility_permission: "macOS Accessibility permission is missing",
  window_off_space: "the selected window is minimized, covered, hidden, or on another desktop — bring it forward with desktop_switch_app",
  window_not_found: "no non-Unswitch window is visible for the selected app right now",
};

/** Window titles in the result are untrusted. Callers wrap it before it reaches the model. */
export function describeLiveView(view: LiveView): string {
  if (view.paused !== undefined) {
    return `No live picture right now: ${NO_PICTURE[view.paused] ?? "the window could not be captured"}. Earlier pictures may be out of date.`;
  }
  const title = scrubCardNumbers(cleanText(view.title, 120));
  return `The live picture now shows ${cleanText(view.app, 80)}${title ? `, window "${title}"` : ""}.` +
    (view.inFront === false ? " The user is in a different window." : "");
}

export function sameLiveView(first: LiveView, second: LiveView): boolean {
  if (first.paused !== undefined || second.paused !== undefined) return first.paused === second.paused;
  return first.app === second.app && (first.inFront === false) === (second.inFront === false) &&
    sameWindowDocument(first.title, second.title, first.app, isBrowserApp(first.app));
}

// Only the next deadline is queued. Never retain pixels for a later slot, or let a capture
// straddling a mutation, pause, approval or reconnection represent the new screen.
export class LiveFrameLoop {
  private timer?: NodeJS.Timeout;
  private generation = 0;
  private pending = false;
  private nextAt = 0;
  /** Last time the broker's own frame limit started. Survives suspend(), unlike the interval metric below. */
  private sentAt = Number.NEGATIVE_INFINITY;
  private acting = false;
  private acceptedAt?: number;
  private actionAt?: number;
  private looks = new Set<(view: LiveView) => void>();

  constructor(private readonly source: FrameSource) {}

  suspend(): void {
    this.generation++;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.actionAt = undefined;
    this.acceptedAt = undefined;
  }

  /** Keep the next slot for an action's result. A capture already under way still finishes, so fast actions cannot starve video. */
  beginAction(): void {
    this.acting = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  endAction(changed: boolean): void {
    this.acting = false;
    if (changed) {
      this.generation++;
      this.actionAt = Date.now();
    }
    this.schedule();
  }

  /** Resolve with the next frame whose capture starts after this call, or with the reason there is none. */
  look(signal: AbortSignal): Promise<LiveView> {
    return new Promise((resolve) => {
      const finish = (view: LiveView) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
        this.looks.delete(finish);
        resolve(view);
      };
      const stop = () => finish({ paused: "unavailable" });
      const timer = setTimeout(stop, LOOK_TIMEOUT_MS);
      timer.unref?.();
      signal.addEventListener("abort", stop, { once: true });
      if (signal.aborted) return stop();
      this.looks.add(finish);
      this.schedule();
    });
  }

  schedule(): void {
    if (this.acting || this.pending || this.source.signal.aborted || !this.source.canStream()) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const delay = this.nextAt - Date.now();
    if (delay > 0) {
      this.timer = setTimeout(() => this.schedule(), delay);
      this.timer.unref?.();
      return;
    }
    this.pending = true;
    this.nextAt = Date.now() + this.source.intervalMs;
    const looks = this.looks;
    this.looks = new Set();
    void this.capture(this.generation)
      .catch(() => this.unavailable("unavailable"))
      .then((view) => {
        // A discarded capture showed nothing, so those callers wait for the next one.
        for (const finish of looks) {
          if (view) finish(view);
          else this.looks.add(finish);
        }
        this.pending = false;
        this.schedule();
      });
  }

  private unavailable(reason: string): LiveView {
    const view = { paused: reason };
    this.source.onStatus(reason);
    this.source.onView(view);
    return view;
  }

  /** Returns what the model now sees, or undefined when the capture was discarded. */
  private async capture(generation: number): Promise<LiveView | undefined> {
    const { chatId, sessionId, signal, selectedApps, selectedAppsLower, hooks, broker, intervalMs, canStream, onStatus, onView } = this.source;
    let frame: LiveDesktopCapturedFrame;
    try {
      frame = await hooks.captureFreshRedactedFrame(chatId, selectedApps, signal);
    } catch {
      frame = { ok: false, pauseReason: "redaction_unverified" };
    }
    if (signal.aborted || generation !== this.generation || !canStream()) {
      // Nothing was sent, so a discarded capture must not use up the frame slot.
      this.nextAt = this.sentAt + intervalMs;
      return;
    }
    if (!frame.ok) return this.unavailable(frame.pauseReason);
    if (frame.redacted !== true || frame.prePostVerified !== true) return this.unavailable("redaction_unverified");
    const blocked = hooks.getBlockedApps();
    if (!liveWindowAllowed(this.source.windowIds, frame.windowId) || !selectedAppsLower.has(frame.app.toLowerCase())) return this.unavailable("unselected_app");
    if (isUnswitchWindowTitle(frame.windowTitle, OWN_PORTS)) return this.unavailable("unswitch_window");
    if (isBlockedAppName(frame.app, blocked) || isBlockedBundleId(frame.app, blocked) ||
        (frame.bundleId && (isBlockedBundleId(frame.bundleId, blocked) || isBlockedAppName(frame.bundleId, blocked)))) {
      return this.unavailable("blocked_app");
    }
    const sent = await broker.sendVideoFrame(sessionId, {
      dataBase64: frame.jpegBase64,
      mimeType: "image/jpeg",
      app: frame.app,
      ...(frame.windowId ? { windowId: frame.windowId } : {}),
      ...(frame.bundleId ? { bundleId: frame.bundleId } : {}),
      redacted: true,
      prePostVerified: true,
    });
    const now = Date.now();
    // Broker acceptance is measured at send time. Capture durations vary between frames.
    if (sent.accepted || sent.reason === "rate_limited") {
      this.sentAt = now;
      this.nextAt = now + intervalMs;
    }
    if (signal.aborted || generation !== this.generation || !canStream()) return;
    if (!sent.accepted) {
      return sent.reason === "rate_limited" ? undefined : this.unavailable(sent.reason ?? "unavailable");
    }
    recordDesktopStepTiming({
      tool: "live_frame", outcome: "ok",
      durations: {
        liveFrameIntervalMs: this.acceptedAt === undefined ? undefined : now - this.acceptedAt,
        liveActionToFrameMs: this.actionAt === undefined ? undefined : now - this.actionAt,
      },
    });
    this.acceptedAt = now;
    this.actionAt = undefined;
    const view: LiveView = {
      app: frame.app,
      title: frame.windowTitle,
      ...(frame.inFront === undefined ? {} : { inFront: frame.inFront }),
    };
    onStatus();
    onView(view);
    return view;
  }
}
