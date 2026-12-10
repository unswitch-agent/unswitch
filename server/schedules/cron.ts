// Pure, zero-dependency schedule validation, human description, and local-time next-run math.

import type { ScheduleKind, ScheduleSpec } from "../../shared/types.ts";

const VALID_KINDS: readonly ScheduleKind[] = ["daily", "weekdays", "weekly", "monthly", "interval", "once", "cron"];
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function parseTimeOfDay(time?: string): { hour: number; minute: number } {
  const m = TIME_RE.exec(String(time ?? "").trim());
  if (!m) throw new Error('Time must be in 24-hour HH:MM format (for example "08:30").');
  return { hour: Number(m[1]), minute: Number(m[2]) };
}

interface ParsedCron {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domWildcard: boolean;
  dowWildcard: boolean;
}

function parseCronField(field: string, min: number, max: number, allowSevenAsZero = false): { values: Set<number>; wildcard: boolean } {
  const trimmed = field.trim();
  if (!trimmed) throw new Error("Cron field cannot be empty.");
  const values = new Set<number>();
  const wildcard = trimmed === "*";

  for (const part of trimmed.split(",")) {
    const piece = part.trim();
    if (!piece) throw new Error(`Invalid cron segment in "${field}".`);
    const [rangePart = "", stepStr, extra] = piece.split("/");
    if (extra !== undefined) throw new Error(`Invalid cron step "${piece}".`);

    const step = stepStr === undefined ? 1 : Number(stepStr);
    if (!Number.isInteger(step) || step < 1 || step > max - min + 1) {
      throw new Error(`Invalid cron step "${piece}".`);
    }

    let start = min;
    let end = max;
    if (rangePart !== "*") {
      if (rangePart.includes("-")) {
        const [a, b, more] = rangePart.split("-");
        if (more !== undefined) throw new Error(`Invalid cron range "${piece}".`);
        start = Number(a);
        end = Number(b);
      } else {
        start = Number(rangePart);
        end = stepStr === undefined ? start : max;
      }
    }

    const maxAllowed = allowSevenAsZero ? 7 : max;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < min || end > maxAllowed || start > end) {
      throw new Error(`Cron value "${piece}" is out of range (${min}-${max}).`);
    }

    for (let v = start; v <= end; v += step) {
      values.add(allowSevenAsZero && v === 7 ? 0 : v);
    }
  }

  if (values.size === 0) throw new Error(`Cron field "${field}" matched no values.`);
  return { values, wildcard };
}

export function parseCronExpression(expr: string): ParsedCron {
  const fields = String(expr ?? "").trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error('Cron expressions must have 5 fields: "minute hour day-of-month month day-of-week" (for example "0 8 * * 1-5").');
  }
  const [f0, f1, f2, f3, f4] = fields;
  if (f0 === undefined || f1 === undefined || f2 === undefined || f3 === undefined || f4 === undefined) {
    throw new Error('Cron expressions must have 5 fields: "minute hour day-of-month month day-of-week" (for example "0 8 * * 1-5").');
  }
  const minute = parseCronField(f0, 0, 59);
  const hour = parseCronField(f1, 0, 23);
  const dom = parseCronField(f2, 1, 31);
  const month = parseCronField(f3, 1, 12);
  const dow = parseCronField(f4, 0, 6, true);
  return {
    minutes: minute.values,
    hours: hour.values,
    daysOfMonth: dom.values,
    months: month.values,
    daysOfWeek: dow.values,
    domWildcard: dom.wildcard,
    dowWildcard: dow.wildcard,
  };
}

/** Validates and canonicalizes a ScheduleSpec coming from UI or tools. */
export function normalizeScheduleSpec(raw: unknown): ScheduleSpec {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Provide a schedule configuration.");
  }
  const r = raw as Record<string, unknown>;
  const kind = VALID_KINDS.find((k) => k === r.kind);
  if (!kind) {
    throw new Error(`Schedule kind must be one of: ${VALID_KINDS.join(", ")}.`);
  }

  switch (kind) {
    case "daily":
    case "weekdays": {
      const time = String(r.time ?? "08:00").trim();
      parseTimeOfDay(time);
      return { kind, time };
    }
    case "weekly": {
      const time = String(r.time ?? "08:00").trim();
      parseTimeOfDay(time);
      const rawDays = Array.isArray(r.daysOfWeek) ? r.daysOfWeek : [];
      const days = [...new Set(rawDays.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort((a, b) => a - b);
      if (days.length === 0) throw new Error("Choose at least one day of the week.");
      return { kind, time, daysOfWeek: days };
    }
    case "monthly": {
      const time = String(r.time ?? "08:00").trim();
      parseTimeOfDay(time);
      const dayOfMonth = Number(r.dayOfMonth ?? 1);
      if (!Number.isInteger(dayOfMonth) || dayOfMonth < 1 || dayOfMonth > 31) {
        throw new Error("Day of month must be between 1 and 31.");
      }
      return { kind, time, dayOfMonth };
    }
    case "interval": {
      const intervalMinutes = Math.round(Number(r.intervalMinutes ?? 60));
      if (!Number.isFinite(intervalMinutes) || intervalMinutes < 5 || intervalMinutes > 10_080) {
        throw new Error("Interval must be between 5 minutes and 7 days (10080 minutes).");
      }
      return { kind, intervalMinutes };
    }
    case "once": {
      const runAt = typeof r.runAt === "number" ? r.runAt : typeof r.runAt === "string" ? Date.parse(r.runAt) : NaN;
      if (!Number.isFinite(runAt) || runAt <= 0) {
        throw new Error("Provide a valid date and time for a one-time task.");
      }
      return { kind, runAt: Math.round(runAt) };
    }
    case "cron": {
      const cron = String(r.cron ?? "").trim().replace(/\s+/g, " ");
      const parsed = parseCronExpression(cron);
      // Enforce the same 5-minute minimum spacing as interval schedules so cron cannot flood runs.
      const mins = [...parsed.minutes].sort((a, b) => a - b);
      let tooFrequent = mins.length > 12;
      for (let i = 1; !tooFrequent && i < mins.length; i++) {
        if ((mins[i] ?? 0) - (mins[i - 1] ?? 0) < 5) tooFrequent = true;
      }
      if (!tooFrequent && mins.length > 0 && 60 - (mins[mins.length - 1] ?? 0) + (mins[0] ?? 0) < 5) {
        const hours = parsed.hours;
        for (const h of hours) {
          if (hours.has((h + 1) % 24)) {
            tooFrequent = true;
            break;
          }
        }
      }
      if (tooFrequent) {
        throw new Error("Cron schedules must be spaced at least 5 minutes apart.");
      }
      return { kind, cron };
    }
  }
}

function daysInMonth(year: number, monthIndex: number): number {
  return new Date(year, monthIndex + 1, 0).getDate();
}

/**
 * Computes the next local-time execution timestamp (epoch ms) strictly after `fromMs`,
 * or `null` if the schedule will not run again (e.g., a past one-time task).
 */
export function computeNextRun(spec: ScheduleSpec, fromMs = Date.now()): number | null {
  switch (spec.kind) {
    case "once": {
      if (typeof spec.runAt !== "number" || !Number.isFinite(spec.runAt)) return null;
      return spec.runAt > fromMs ? spec.runAt : null;
    }
    case "interval": {
      const mins = Math.max(5, Math.min(10_080, Math.round(spec.intervalMinutes ?? 60)));
      return fromMs + mins * 60_000;
    }
    case "daily": {
      const { hour, minute } = parseTimeOfDay(spec.time ?? "08:00");
      const d = new Date(fromMs);
      d.setSeconds(0, 0);
      d.setHours(hour, minute, 0, 0);
      if (d.getTime() <= fromMs) d.setDate(d.getDate() + 1);
      return d.getTime();
    }
    case "weekdays": {
      const { hour, minute } = parseTimeOfDay(spec.time ?? "08:00");
      const d = new Date(fromMs);
      d.setHours(hour, minute, 0, 0);
      if (d.getTime() <= fromMs) d.setDate(d.getDate() + 1);
      while (d.getDay() === 0 || d.getDay() === 6) {
        d.setDate(d.getDate() + 1);
      }
      return d.getTime();
    }
    case "weekly": {
      const { hour, minute } = parseTimeOfDay(spec.time ?? "08:00");
      const days = new Set(spec.daysOfWeek?.length ? spec.daysOfWeek : [1]);
      const d = new Date(fromMs);
      d.setHours(hour, minute, 0, 0);
      if (d.getTime() <= fromMs) d.setDate(d.getDate() + 1);
      for (let i = 0; i < 8; i++) {
        if (days.has(d.getDay())) return d.getTime();
        d.setDate(d.getDate() + 1);
      }
      return null;
    }
    case "monthly": {
      const { hour, minute } = parseTimeOfDay(spec.time ?? "08:00");
      const targetDay = Math.max(1, Math.min(31, Math.round(spec.dayOfMonth ?? 1)));
      const base = new Date(fromMs);
      for (let offset = 0; offset < 24; offset++) {
        const y = base.getFullYear() + Math.floor((base.getMonth() + offset) / 12);
        const m = (base.getMonth() + offset) % 12;
        const clamped = Math.min(targetDay, daysInMonth(y, m));
        const cand = new Date(y, m, clamped, hour, minute, 0, 0);
        if (cand.getTime() > fromMs) return cand.getTime();
      }
      return null;
    }
    case "cron": {
      const parsed = parseCronExpression(spec.cron ?? "");
      // Start at the next whole minute after fromMs; scan up to 4 years cleanly by skipping non-matching months/days/hours.
      const d = new Date(fromMs);
      d.setSeconds(0, 0);
      d.setMinutes(d.getMinutes() + 1);
      const maxYear = d.getFullYear() + 4;

      for (let guard = 0; guard < 100_000 && d.getFullYear() <= maxYear; guard++) {
        const month = d.getMonth() + 1;
        if (!parsed.months.has(month)) {
          d.setMonth(d.getMonth() + 1, 1);
          d.setHours(0, 0, 0, 0);
          continue;
        }
        const domMatch = parsed.daysOfMonth.has(d.getDate());
        const dowMatch = parsed.daysOfWeek.has(d.getDay());
        // Standard Vixie cron semantics: if both DOM and DOW are restricted, either matches; otherwise both must match.
        const dayOk =
          !parsed.domWildcard && !parsed.dowWildcard ? domMatch || dowMatch : domMatch && dowMatch;
        if (!dayOk) {
          d.setDate(d.getDate() + 1);
          d.setHours(0, 0, 0, 0);
          continue;
        }
        if (!parsed.hours.has(d.getHours())) {
          d.setHours(d.getHours() + 1, 0, 0, 0);
          continue;
        }
        if (!parsed.minutes.has(d.getMinutes())) {
          d.setMinutes(d.getMinutes() + 1, 0, 0);
          continue;
        }
        return d.getTime();
      }
      return null;
    }
  }
}

const DAY_NAMES_EN = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const DAY_NAMES_PT = ["Dom", "Seg", "Ter", "Qua", "Qui", "Sex", "Sáb"] as const;

export function describeSchedule(spec: ScheduleSpec, locale: "en" | "pt-BR" = "en"): string {
  const pt = locale === "pt-BR";
  switch (spec.kind) {
    case "daily":
      return pt ? `Todos os dias às ${spec.time ?? "08:00"}` : `Every day at ${spec.time ?? "08:00"}`;
    case "weekdays":
      return pt ? `Dias úteis (Seg–Sex) às ${spec.time ?? "08:00"}` : `Weekdays (Mon–Fri) at ${spec.time ?? "08:00"}`;
    case "weekly": {
      const names = pt ? DAY_NAMES_PT : DAY_NAMES_EN;
      const days = (spec.daysOfWeek ?? [1]).map((d) => names[d] ?? "").filter(Boolean).join(", ");
      return pt ? `Semanalmente (${days}) às ${spec.time ?? "08:00"}` : `Weekly on ${days} at ${spec.time ?? "08:00"}`;
    }
    case "monthly":
      return pt ? `Mensalmente no dia ${spec.dayOfMonth ?? 1} às ${spec.time ?? "08:00"}` : `Monthly on day ${spec.dayOfMonth ?? 1} at ${spec.time ?? "08:00"}`;
    case "interval": {
      const mins = spec.intervalMinutes ?? 60;
      if (mins % 60 === 0) {
        const hrs = mins / 60;
        if (pt) return hrs === 1 ? "A cada hora" : `A cada ${hrs} horas`;
        return hrs === 1 ? "Every hour" : `Every ${hrs} hours`;
      }
      return pt ? `A cada ${mins} minutos` : `Every ${mins} minutes`;
    }
    case "once":
      return spec.runAt
        ? (pt ? `Uma vez em ${new Date(spec.runAt).toLocaleString("pt-BR")}` : `Once on ${new Date(spec.runAt).toLocaleString()}`)
        : (pt ? "Uma vez" : "One time");
    case "cron":
      return `Cron: ${spec.cron ?? ""}`;
  }
}
