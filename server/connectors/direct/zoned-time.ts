/** The instant of a clock time in a named zone, or nothing when the name is not one this computer knows. */
export function zonedInstant(local: string, zone: string): string | undefined {
  const guess = Date.parse(local + "Z");
  if (!Number.isFinite(guess)) return;
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch {
    // Outlook also writes zone names that only Windows knows.
    return;
  }
  const shown = (at: number) => {
    const part = Object.fromEntries(format.formatToParts(at).map(({ type, value }) => [type, value]));
    return Date.parse(`${part.year}-${part.month}-${part.day}T${part.hour}:${part.minute}:${part.second}Z`);
  };
  // The offset is looked up again at the corrected time, for a time close to a clock change.
  let at = guess - (shown(guess) - guess);
  at = guess - (shown(at) - at);
  return new Date(at).toISOString();
}
