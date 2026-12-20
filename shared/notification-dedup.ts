// Phase 3 A4: Canonical notification deduplication keys and quiet-hours check.
// Pure helper shared across server (`jobs/reviews.ts`, `today/store.ts`) and browser (`useTodayAlerts.ts`).

export interface QuietHoursConfig {
  enabled: boolean;
  start: string; // HH:MM
  end: string;   // HH:MM
}

export function notificationKey(occurrenceId: string, reason: string, revision: number): string {
  const cleanOcc = occurrenceId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
  const cleanReason = reason.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 32);
  const safeRev = Math.max(0, Math.floor(revision));
  return `notif:${cleanOcc}:${cleanReason}:${safeRev}`;
}

function parseMinutes(hhmm: string): number | null {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm.trim());
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

export function isInQuietHours(now: number | Date, quietHours: QuietHoursConfig | undefined): boolean {
  if (!quietHours?.enabled) return false;
  const start = parseMinutes(quietHours.start);
  const end = parseMinutes(quietHours.end);
  if (start === null || end === null || start === end) return false;
  const d = typeof now === "number" ? new Date(now) : now;
  const cur = d.getHours() * 60 + d.getMinutes();
  if (start < end) {
    return cur >= start && cur < end;
  }
  // Overnight quiet window (e.g. 22:00 -> 07:00)
  return cur >= start || cur < end;
}

export function shouldSuppressNotification(opts: {
  now: number;
  quietHours?: QuietHoursConfig;
  snoozedUntil?: number;
}): boolean {
  if (opts.snoozedUntil !== undefined && opts.snoozedUntil > opts.now) return true;
  return isInQuietHours(opts.now, opts.quietHours);
}
