// Shared calendar-date helpers for health/biometric connectors (Garmin Connect, Oura Ring).

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function todayIsoDate(now = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function shiftIsoDate(iso: string, deltaDays: number): string {
  const [y = 0, m = 1, d = 1] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
}

export function validateIsoDate(value: unknown, label: string): string {
  if (typeof value !== "string" || !ISO_DATE_RE.test(value.trim())) {
    throw new Error(`${label} must be formatted as YYYY-MM-DD.`);
  }
  const clean = value.trim();
  const [y = 0, m = 0, d = 0] = clean.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() + 1 !== m || dt.getUTCDate() !== d) {
    throw new Error(`${label} ("${clean}") is not a valid calendar date.`);
  }
  return clean;
}

export function resolveIsoDateRange(
  args: { date?: unknown; startDate?: unknown; endDate?: unknown },
  defaultDays: number,
  maxDays = 90,
): { startDate: string; endDate: string; singleDate?: string } {
  if (args.date !== undefined && args.date !== "") {
    const single = validateIsoDate(args.date, "date");
    return { startDate: single, endDate: single, singleDate: single };
  }
  const endDate = args.endDate !== undefined && args.endDate !== "" ? validateIsoDate(args.endDate, "endDate") : todayIsoDate();
  const startDate =
    args.startDate !== undefined && args.startDate !== ""
      ? validateIsoDate(args.startDate, "startDate")
      : shiftIsoDate(endDate, -(defaultDays - 1));

  const startMs = Date.parse(`${startDate}T00:00:00Z`);
  const endMs = Date.parse(`${endDate}T00:00:00Z`);
  if (startMs > endMs) {
    throw new Error(`startDate (${startDate}) cannot be after endDate (${endDate}).`);
  }
  const spanDays = Math.round((endMs - startMs) / 86_400_000) + 1;
  if (spanDays > maxDays) {
    throw new Error(`Date range cannot exceed ${maxDays} days (requested ${spanDays} days). Split into smaller windows.`);
  }
  return { startDate, endDate, singleDate: startDate === endDate ? startDate : undefined };
}

export function splitIsoDateRange(
  startDate: string,
  endDate: string,
  maxChunkDays: number,
): { startDate: string; endDate: string }[] {
  const start = validateIsoDate(startDate, "startDate");
  const end = validateIsoDate(endDate, "endDate");
  if (!Number.isSafeInteger(maxChunkDays) || maxChunkDays < 1) {
    throw new Error("maxChunkDays must be a positive integer.");
  }
  const startMs = Date.parse(`${start}T00:00:00Z`);
  const endMs = Date.parse(`${end}T00:00:00Z`);
  if (startMs > endMs) {
    throw new Error(`startDate (${start}) cannot be after endDate (${end}).`);
  }
  const chunks: { startDate: string; endDate: string }[] = [];
  let cursor = start;
  while (true) {
    const candidateEnd = shiftIsoDate(cursor, maxChunkDays - 1);
    const chunkEnd = candidateEnd > end ? end : candidateEnd;
    chunks.push({ startDate: cursor, endDate: chunkEnd });
    if (chunkEnd === end) break;
    cursor = shiftIsoDate(chunkEnd, 1);
  }
  return chunks;
}
