/** Making one takes far longer than using it, and a calendar asks about the same few zones for every event. */
const formats = new Map<string, Intl.DateTimeFormat | undefined>();
/** The names come from calendar files, so there can be any number of them. */
const MAX_FORMATS = 100;

function formatFor(zone: string): Intl.DateTimeFormat | undefined {
  if (formats.has(zone)) return formats.get(zone);
  let format: Intl.DateTimeFormat | undefined;
  try {
    format = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch {
    // Outlook also writes zone names that only Windows knows.
  }
  if (formats.size >= MAX_FORMATS) formats.clear();
  formats.set(zone, format);
  return format;
}

/** How far the clock of a named zone is ahead of UTC at a moment, in milliseconds. Nothing when this computer doesn't know the name. */
export function zoneOffset(at: number, zone: string): number | undefined {
  const format = formatFor(zone);
  if (!format) return;
  const part = Object.fromEntries(format.formatToParts(at).map(({ type, value }) => [type, value]));
  return Date.parse(`${part.year}-${part.month}-${part.day}T${part.hour}:${part.minute}:${part.second}Z`) - at;
}

/** The instant of a clock time in a named zone, or nothing when the name is not one this computer knows. */
export function zonedInstant(local: string, zone: string): string | undefined {
  const guess = Date.parse(local + "Z");
  if (!Number.isFinite(guess)) return;
  // The offset is looked up again at the corrected time, for a time close to a clock change.
  const first = zoneOffset(guess, zone), offset = first === undefined ? undefined : zoneOffset(guess - first, zone);
  return offset === undefined ? undefined : new Date(guess - offset).toISOString();
}

/** The clock time of a moment in a named zone, such as 2026-12-24T18:00:00. */
export function zonedClock(moment: string, zone: string): string | undefined {
  const at = Date.parse(moment), offset = Number.isFinite(at) ? zoneOffset(at, zone) : undefined;
  return offset === undefined ? undefined : new Date(at + offset).toISOString().slice(0, 19);
}
