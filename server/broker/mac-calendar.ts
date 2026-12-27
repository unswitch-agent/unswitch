import { randomUUID } from "node:crypto";
import { isRecord } from "../../shared/record.ts";
import type { MacCalendarChoice } from "../../shared/types/connections.ts";
import { macCalendarEffect, macDetails, macEvents } from "../connectors/direct/mac-calendar-protocol.ts";
import { macCalendarAvailable, runMacCalendar } from "./mac-calendar-helper.ts";
import { authorizeProviderSend } from "./provider-authority.ts";

const failed = () => new Error("Could not access this Mac calendar. Check Calendar permission and the selected account.");
const changed = () => new Error("The calendar or event changed. List it again before making changes.");
const denied = () => new Error("Mac calendar access denied.");

function verified(response: unknown) {
  if (!isRecord(response)) throw failed();
  if (response.error === "denied") throw denied();
  if (response.error === "changed") throw changed();
  if (response.error) throw failed();
  return response;
}

function label(value: unknown) {
  if (typeof value !== "string") throw failed();
  const text = value.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim();
  if (!text || text.length > 512) throw failed();
  return text;
}

/** Only a short-lived, single-use picker handle leaves the broker. Confirm enrollment
 * in a native prompt for exactly the calendar chosen, even if TCC already granted access. */
export class MacCalendar {
  private choices = new Map<string, MacCalendarChoice>();
  private staged?: { token: string; calendar: MacCalendarChoice };
  private generation = 0;
  private deadline = 0;

  available() { return macCalendarAvailable(); }

  async run(input: Record<string, unknown>, signal?: AbortSignal) {
    return runMacCalendar(input, signal);
  }

  cancel() {
    this.generation++;
    this.staged = undefined;
    this.choices.clear();
    this.deadline = 0;
  }

  async calendars(signal: AbortSignal) {
    this.cancel();
    const current = this.generation;
    const { calendars } = verified(await this.run({ op: "calendars" }, signal));
    if (!Array.isArray(calendars) || calendars.length > 1000 || signal.aborted || current !== this.generation) throw failed();
    const choices = new Map<string, MacCalendarChoice>();
    const seen = new Set<string>();
    for (const row of calendars) {
      if (!isRecord(row) || typeof row.id !== "string" || !/^[a-f0-9]{64}$/.test(row.id) ||
          seen.has(row.id) || typeof row.writable !== "boolean") throw failed();
      seen.add(row.id);
      choices.set(randomUUID(), { id: row.id, writable: row.writable, title: label(row.title), source: label(row.source) });
    }
    this.deadline = Date.now() + 300_000;
    this.choices = choices;
    return { calendars: Array.from(choices, ([id, item]) => ({ ...item, id })) };
  }

  async verify(id: unknown, signal: AbortSignal) {
    const calendar = typeof id === "string" && this.choices.get(id);
    if (!calendar || !calendar.writable || Date.now() >= this.deadline) throw changed();
    this.cancel();
    const current = this.generation;
    const result = verified(await this.run({ op: "verify", id: calendar.id }, signal));
    if (result.ok !== true || signal.aborted || current !== this.generation) throw failed();
    const token = randomUUID();
    this.staged = { token, calendar };
    this.deadline = Date.now() + 30_000;
    return { token };
  }

  take(token: unknown) {
    const row = this.staged;
    if (!row || token !== row.token || Date.now() >= this.deadline) throw changed();
    this.cancel();
    const { id, title, source } = row.calendar;
    return { macCalendarId: id, macCalendar: { title, source } };
  }

  async execute(id: string, params: Record<string, unknown>, signal?: AbortSignal) {
    const effect = macCalendarEffect(params);
    if (!isRecord(params.mac) || !/^[a-f0-9]{64}$/.test(id)) throw failed();
    await authorizeProviderSend();
    signal?.throwIfAborted();
    const result = verified(await this.run({ ...params.mac, id }, signal));
    if (effect === "read") {
      await authorizeProviderSend();
      signal?.throwIfAborted();
      if (params.mac.op === "details") return { ok: true, body: JSON.stringify(macDetails(result.details)) };
      // A helper from before the page could show and set how events repeat says nothing about it.
      return { ok: true, body: JSON.stringify(macEvents(result.events)), ...(result.repeats === true ? { repeats: true } : {}) };
    }
    if (result.ok !== true) throw failed();
    return { ok: true, body: "" };
  }
}
