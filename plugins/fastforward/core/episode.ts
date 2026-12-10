// Chronological screen episode formatting & delta deduplication (Section 5.1).
// Pure TypeScript with zero OS dependencies.

import { createHash } from "node:crypto";
import { cleanText, scrubCardNumbers } from "../../../server/desktop/guardrails.ts";

export type KeyframeTrigger = "initial" | "window-switch" | "click" | "change" | "final";

export interface RecordedScreen {
  /** Epoch milliseconds when this screen state was captured. */
  time: number;
  app: string;
  bundleId?: string;
  window: string;
  /** Vision OCR or accessibility text collected from this window. */
  text: string;
  /** Optional RAM-only redacted JPEG keyframe encoded by the macOS observer. */
  keyframeJpegBase64?: string;
  keyframeTrigger?: KeyframeTrigger;
  /** Normalized click location inside the captured window (`0..1`), when non-secure. */
  clickX?: number;
  clickY?: number;
}

export interface EpisodeKeyframe {
  id: string;
  screen: number;
  app: string;
  window: string;
  trigger: KeyframeTrigger;
  clickX?: number;
  clickY?: number;
  mimeType: "image/jpeg";
  data: string;
  bytes: number;
  sha256: string;
  label: string;
  caption: string;
}

export const MAX_EPISODE_KEYFRAMES = 6;
export const MAX_KEYFRAME_BYTES = 600 * 1024;
export const MAX_TOTAL_KEYFRAME_BYTES = Math.floor(2.5 * 1024 * 1024);

const KEYFRAME_TRIGGERS = new Set<KeyframeTrigger>(["initial", "window-switch", "click", "change", "final"]);

export function isKeyframeTrigger(value: unknown): value is KeyframeTrigger {
  return typeof value === "string" && KEYFRAME_TRIGGERS.has(value as KeyframeTrigger);
}

export type ActivityKind = "switchedApp" | "clicked" | "typed" | "copied";

export interface ActivityEvent {
  time: number;
  kind: ActivityKind;
  app: string;
  bundleId?: string;
  window?: string;
  detail: string;
}

export interface Episode {
  /** Chronologically ordered screens (oldest -> newest). */
  screens: RecordedScreen[];
  /** Chronologically ordered user actions captured during the episode. */
  events: ActivityEvent[];
  /** Optional full concatenated searchable text (built lazily if omitted). */
  searchText?: string;
}

export interface NumberedScreen extends RecordedScreen {
  /** 1-based screen index matching the formatted episode prompt. */
  id: number;
}

export function normalizeAlphaNum(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function alphaNumTokens(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 0);
}

function formatEventLine(ev: ActivityEvent): string {
  const detail = scrubCardNumbers(cleanText(ev.detail, 160));
  switch (ev.kind) {
    case "switchedApp":
      return `switched to ${ev.app}${ev.window ? ` (${cleanText(ev.window, 70)})` : ""}`;
    case "clicked":
      return `clicked ${detail}`;
    case "typed":
      return `typed ${detail}`;
    case "copied":
      return `copied ${detail}`;
  }
}

export function numberedScreens(episode: Episode): NumberedScreen[] {
  return [...episode.screens]
    .sort((a, b) => a.time - b.time)
    .map((screen, idx) => ({ ...screen, id: idx + 1 }));
}

export function buildEpisodeSearchText(episode: Episode): string {
  const parts: string[] = [];
  for (const s of episode.screens) {
    parts.push(s.app, s.window, s.text);
  }
  for (const ev of episode.events) {
    parts.push(ev.app, ev.window ?? "", ev.detail);
  }
  return scrubCardNumbers(parts.join("\n"));
}

/**
 * Formats an Episode using the spec's Section 5.1 delta-encoded algorithm:
 * - Assigns 1-based IDs (1..N) chronologically.
 * - Allocates share = max(250, floor(maxChars / (N + 1))); screens 1..N-1 get `share`, screen N gets `2 * share`.
 * - Tracks normalized alphanumeric line keys so earlier screens only emit unseen lines; final screen N emits full text.
 * - Associates up to 8 newest ActivityEvents per screen interval [screen[i].time, screen[i+1].time).
 * - Always scrubs card numbers.
 */
export function formatEpisodePrompt(
  episode: Episode,
  opts: { maxChars?: number } = {},
): { prompt: string; screens: NumberedScreen[] } {
  const maxChars = Math.max(1500, opts.maxChars ?? 60_000);
  const screens = numberedScreens(episode);
  const events = [...episode.events].sort((a, b) => a.time - b.time);

  if (!screens.length) {
    const fallbackEvents = events.slice(-20).map((e) => `- [${e.app}] ${formatEventLine(e)}`);
    return {
      prompt: scrubCardNumbers(
        fallbackEvents.length ? `Recent activity (no screens captured):\n${fallbackEvents.join("\n")}` : "No recent desktop screens or activity recorded.",
      ),
      screens: [],
    };
  }

  const N = screens.length;
  const share = Math.max(250, Math.floor(maxChars / (N + 1)));
  const seenLines = new Set<string>();
  const sections: string[] = [];

  for (let i = 0; i < N; i++) {
    const screen = screens[i];
    const isLast = i === N - 1;
    const budget = isLast ? share * 2 : share;

    const rawLines = screen.text.split(/\r?\n/);
    const keptLines: string[] = [];
    let used = 0;

    for (const rawLine of rawLines) {
      const trimmed = rawLine.trim();
      if (trimmed.length < 2) continue;
      const clipped = trimmed.slice(0, 160);
      const key = normalizeAlphaNum(clipped);
      if (!key) continue;
      if (!isLast && seenLines.has(key)) continue;
      seenLines.add(key);

      if (used + clipped.length + 1 > budget) break;
      keptLines.push(clipped);
      used += clipped.length + 1;
    }

    const nextTime = i + 1 < N ? screens[i + 1].time : Number.POSITIVE_INFINITY;
    const intervalEvents = events
      .filter((ev) => (i === 0 ? ev.time < nextTime : ev.time >= screen.time && ev.time < nextTime))
      .slice(-8);

    const header = `=== Screen ${screen.id}${isLast ? " (CURRENT)" : ""}: ${cleanText(screen.app, 60)} — ${cleanText(screen.window, 100)} ===`;
    const body = keptLines.length ? keptLines.join("\n") : "(no new visible text)";
    const eventFooter = intervalEvents.length
      ? `\nThe person then: ${intervalEvents.map((e) => formatEventLine(e)).join("; ")}`
      : "";

    sections.push(`${header}\n${body}${eventFooter}`);
  }

  const joined = sections.join("\n\n");
  return {
    prompt: scrubCardNumbers(joined),
    screens,
  };
}

/**
 * Checks whether a candidate extracted value is grounded in the episode (Section 5.1):
 * 1. Normalized alphanumeric substring (len >= 2) appears in a screen's normalized text, OR
 * 2. For multi-token values (>= 2 tokens), every alphanumeric token appears on the same screen, OR
 * 3. Normalized value appears in a `.typed` activity event (attributed to the last screen).
 * Returns the 1-based verified screen ID, or null if ungrounded.
 */
export function findScreenShowing(episode: Episode, value: string, preferredScreen?: number): number | null {
  const norm = normalizeAlphaNum(value);
  if (norm.length < 2) return null;
  const tokens = alphaNumTokens(value);
  const screens = numberedScreens(episode);
  if (!screens.length) return null;

  // Check preferred screen first, then newest -> oldest.
  const ordered: NumberedScreen[] = [];
  const preferred = preferredScreen ? screens.find((s) => s.id === preferredScreen) : undefined;
  if (preferred) ordered.push(preferred);
  for (let i = screens.length - 1; i >= 0; i--) {
    if (screens[i].id !== preferred?.id) ordered.push(screens[i]);
  }

  for (const screen of ordered) {
    const hay = `${screen.app}\n${screen.window}\n${screen.text}`;
    const hayNorm = normalizeAlphaNum(hay);
    if (hayNorm.includes(norm)) return screen.id;
    if (tokens.length >= 2) {
      const hayTokens = new Set(alphaNumTokens(hay));
      if (tokens.every((t) => hayTokens.has(t))) return screen.id;
    }
  }

  // Fallback: check `.typed` events (attributed to the last screen).
  for (const ev of episode.events) {
    if (ev.kind !== "typed") continue;
    const evNorm = normalizeAlphaNum(ev.detail);
    if (evNorm.includes(norm)) return screens[screens.length - 1].id;
  }

  return null;
}

function normalizeWindowKey(app: string, bundleId: string | undefined, window: string): string {
  const base = (bundleId || app).toLowerCase();
  const normWindow = window.toLowerCase().replace(/\d+/g, "#");
  return `${base}|${normWindow}`;
}

/**
 * Selects up to `maxCount` chronological keyframe indices from a screen list, prioritizing:
 * first & final screens, first occurrence of each distinct window, click targets, and recent changes.
 */
export function selectKeyframeIndices(
  screens: readonly { windowKey: string; trigger?: KeyframeTrigger; hasImage: boolean }[],
  maxCount = MAX_EPISODE_KEYFRAMES,
): Set<number> {
  const valid: number[] = [];
  for (let i = 0; i < screens.length; i++) {
    if (screens[i].hasImage) valid.push(i);
  }
  if (!valid.length || maxCount <= 0) return new Set();
  if (valid.length <= maxCount) return new Set(valid);

  const selected = new Set<number>();
  selected.add(valid[0]);
  selected.add(valid[valid.length - 1]);

  const seenWindows = new Set<string>();
  for (const idx of valid) {
    if (selected.size >= maxCount) break;
    const key = screens[idx].windowKey;
    if (!seenWindows.has(key)) {
      seenWindows.add(key);
      selected.add(idx);
    }
  }

  const clicks = valid.filter((idx) => screens[idx].trigger === "click" && !selected.has(idx));
  const clickSlots = maxCount - selected.size;
  if (clickSlots > 0 && clicks.length > 0) {
    if (clicks.length <= clickSlots) {
      for (const idx of clicks) selected.add(idx);
    } else if (clickSlots === 1) {
      selected.add(clicks[clicks.length - 1]);
    } else {
      for (let k = 0; k < clickSlots; k++) {
        const pos = Math.round((k * (clicks.length - 1)) / (clickSlots - 1));
        selected.add(clicks[pos]);
      }
    }
  }

  const remaining = valid.filter((idx) => !selected.has(idx));
  const restSlots = maxCount - selected.size;
  if (restSlots > 0 && remaining.length > 0) {
    if (remaining.length <= restSlots) {
      for (const idx of remaining) selected.add(idx);
    } else if (restSlots === 1) {
      selected.add(remaining[remaining.length - 1]);
    } else {
      for (let k = 0; k < restSlots; k++) {
        const pos = Math.round((k * (remaining.length - 1)) / (restSlots - 1));
        selected.add(remaining[pos]);
      }
    }
  }

  return selected;
}

function decodeValidJpeg(raw: string | undefined, maxImageBytes: number): { data: string; bytes: number; sha256: string } | null {
  if (typeof raw !== "string") return null;
  const compact = raw.replace(/\s+/g, "");
  if (!compact || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) return null;
  const buf = Buffer.from(compact, "base64");
  if (buf.length < 4 || buf.length > maxImageBytes) return null;
  // Require JPEG SOI magic bytes (FF D8 FF).
  if (buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) return null;
  const canonical = buf.toString("base64");
  if (canonical.replace(/=+$/, "") !== compact.replace(/=+$/, "")) return null;
  return {
    data: canonical,
    bytes: buf.length,
    sha256: createHash("sha256").update(buf).digest("hex"),
  };
}

/**
 * Validates and selects up to `maxCount` redacted JPEG keyframes from chronologically numbered screens.
 * Invalid, non-JPEG, or oversized payloads are silently dropped (fail-closed).
 */
export function extractEpisodeKeyframes(
  screens: readonly NumberedScreen[],
  opts: { maxCount?: number; maxImageBytes?: number; maxTotalBytes?: number } = {},
): EpisodeKeyframe[] {
  const maxCount = Math.max(0, opts.maxCount ?? MAX_EPISODE_KEYFRAMES);
  const maxImageBytes = Math.max(1, opts.maxImageBytes ?? MAX_KEYFRAME_BYTES);
  const maxTotalBytes = Math.max(1, opts.maxTotalBytes ?? MAX_TOTAL_KEYFRAME_BYTES);
  if (maxCount === 0 || screens.length === 0) return [];

  type Candidate = {
    screen: NumberedScreen;
    decoded: { data: string; bytes: number; sha256: string };
    trigger: KeyframeTrigger;
    windowKey: string;
  };
  const candidates: Candidate[] = [];
  for (const screen of screens) {
    const decoded = decodeValidJpeg(screen.keyframeJpegBase64, maxImageBytes);
    if (!decoded) continue;
    const trigger: KeyframeTrigger = isKeyframeTrigger(screen.keyframeTrigger) ? screen.keyframeTrigger : "change";
    candidates.push({
      screen,
      decoded,
      trigger,
      windowKey: normalizeWindowKey(screen.app, screen.bundleId, screen.window),
    });
  }
  if (!candidates.length) return [];

  const chosen = selectKeyframeIndices(
    candidates.map((c) => ({ windowKey: c.windowKey, trigger: c.trigger, hasImage: true })),
    maxCount,
  );
  const chosenOrdered = [...chosen].sort((a, b) => a - b);

  // Enforce cumulative byte cap while giving first and final keyframes priority.
  const anchors = new Set<number>([chosenOrdered[0], chosenOrdered[chosenOrdered.length - 1]]);
  const keptFlags = Array.from({ length: chosenOrdered.length }, () => false);
  let totalBytes = 0;

  for (let i = 0; i < chosenOrdered.length; i++) {
    if (!anchors.has(chosenOrdered[i])) continue;
    const bytes = candidates[chosenOrdered[i]].decoded.bytes;
    if (totalBytes + bytes <= maxTotalBytes) {
      keptFlags[i] = true;
      totalBytes += bytes;
    }
  }
  for (let i = 0; i < chosenOrdered.length; i++) {
    if (keptFlags[i]) continue;
    const bytes = candidates[chosenOrdered[i]].decoded.bytes;
    if (totalBytes + bytes <= maxTotalBytes) {
      keptFlags[i] = true;
      totalBytes += bytes;
    }
  }

  const out: EpisodeKeyframe[] = [];
  for (let i = 0; i < chosenOrdered.length; i++) {
    if (!keptFlags[i]) continue;
    const { screen, decoded, trigger } = candidates[chosenOrdered[i]];
    const cleanApp = scrubCardNumbers(cleanText(screen.app, 60)) || "App";
    const cleanWin = scrubCardNumbers(cleanText(screen.window, 100));
    const targetDesc = cleanWin ? `${cleanApp} — ${cleanWin}` : cleanApp;
    const clickX = typeof screen.clickX === "number" && Number.isFinite(screen.clickX)
      ? Math.min(1, Math.max(0, screen.clickX))
      : undefined;
    const clickY = typeof screen.clickY === "number" && Number.isFinite(screen.clickY)
      ? Math.min(1, Math.max(0, screen.clickY))
      : undefined;
    const isClick = trigger === "click";
    out.push({
      id: `kf-${out.length + 1}`,
      screen: screen.id,
      app: cleanApp,
      window: cleanWin,
      trigger,
      ...(clickX !== undefined && clickY !== undefined ? { clickX, clickY } : {}),
      mimeType: "image/jpeg",
      data: decoded.data,
      bytes: decoded.bytes,
      sha256: decoded.sha256,
      label: isClick ? `Screen ${screen.id} · ${targetDesc} (click)` : `Screen ${screen.id} · ${targetDesc}`,
      caption: isClick
        ? `Keyframe for Screen ${screen.id} (${targetDesc}; red ring marks click target):`
        : `Keyframe for Screen ${screen.id} (${targetDesc}; redacted window snapshot):`,
    });
  }
  return out;
}
