interface BrowserFrame {
  seq: number;
  docEpoch: number;
  modeEpoch: number;
  width: number;
  height: number;
  jpegBase64: string;
}

interface Page {
  docEpoch: number;
  modeEpoch: number;
  mode: string;
  currentUrl: string;
}

export interface PaintedFrame {
  frame: BrowserFrame;
  url: string;
}

// Only the last successful paint survives losing a view. Each authenticated
// stream has its own decoder, pending frame and acknowledgement.
export function createBrowserRenderer(
  page: () => Page | null,
  canvas: () => HTMLCanvasElement | null,
  cache: { current: PaintedFrame | null },
) {
  let pending: BrowserFrame | null = null;
  let decoding: BrowserFrame | null = null;
  let painted: BrowserFrame | null = null;

  const matches = (frame: BrowserFrame, active: Page) =>
    frame.docEpoch === active.docEpoch && frame.modeEpoch === active.modeEpoch;
  // A paused view is read-only. The previous paint of this same document
  // can cover a slow capture, but cannot acknowledge the new mode.
  const preview = (frame: BrowserFrame, active: Page) =>
    active.mode === "paused" && frame.docEpoch === active.docEpoch && frame.modeEpoch < active.modeEpoch &&
    frame === cache.current?.frame && active.currentUrl === cache.current.url;

  const drain = async () => {
    if (decoding) return;
    while (pending) {
      const frame = pending;
      const target = canvas();
      const active = page();
      if (!target || !active) break;
      // The final screenshot can precede the state for a navigation.
      if (frame.docEpoch > active.docEpoch || frame.modeEpoch > active.modeEpoch) break;
      pending = null;
      if (!matches(frame, active) && !preview(frame, active)) continue;
      decoding = frame;
      try {
        const bin = atob(frame.jpegBase64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }));
        try {
          const now = page();
          if (!now || canvas() !== target || (!matches(frame, now) && !preview(frame, now))) continue;
          if (target.width !== frame.width || target.height !== frame.height) {
            target.width = frame.width;
            target.height = frame.height;
          }
          const ctx = target.getContext("2d");
          if (!ctx || ctx.isContextLost?.()) {
            painted = null;
            continue;
          }
          ctx.drawImage(bitmap, 0, 0, target.width, target.height);
          if (matches(frame, now)) {
            painted = frame;
            cache.current = { frame, url: now.currentUrl };
          }
        } finally {
          bitmap.close();
        }
      } catch {
        // Keep a good prior paint and let the next heartbeat request a fresh one.
        painted = null;
      }
    }
    decoding = null;
  };

  return {
    receive(frame: BrowserFrame) {
      const active = page();
      if (!active || frame.docEpoch < active.docEpoch || frame.modeEpoch < active.modeEpoch) return;
      pending = frame;
      void drain();
    },
    restore() {
      // A focus event during decode must never queue older pixels behind it.
      pending ??= decoding ?? cache.current?.frame ?? null;
      void drain();
    },
    advance() { void drain(); },
    lastFrameSeq() {
      const active = page();
      return painted && active && matches(painted, active) ? painted.seq : 0;
    },
  };
}
