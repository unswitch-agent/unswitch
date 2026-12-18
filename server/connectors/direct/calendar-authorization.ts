import { isDeepStrictEqual } from "node:util";
import ICAL from "ical.js";
import { isRecord } from "../../../shared/record.ts";
import type { DirectAuthorization } from "../../broker/direct-effect.ts";
import type { CalendarRequest } from "./caldav-discovery.ts";
import { calendarEffect, schedulingAudience, type SchedulingAudience } from "./calendar-effect.ts";

export const calendarMismatch = () => new Error("The calendar request does not match the reviewed operation.");

/** Only UID for a new event and DTSTAMP for the affected event are generated at execution.
 * Rebuild every other byte from the review and the response to its conditional GET. */
interface GeneratedEventFields {
  uid: string;
  audience: SchedulingAudience;
  stampFor: (index: number) => ICAL.Time;
}

function generatedFields(body: string, owner: string): GeneratedEventFields {
  const events = ICAL.Component.fromString(body).getAllSubcomponents("vevent");
  return {
    uid: String(events[0]?.getFirstPropertyValue("uid") ?? ""),
    audience: schedulingAudience(events, owner),
    stampFor(index) {
      const stamp = events[index]?.getFirstPropertyValue("dtstamp");
      if (!(stamp instanceof ICAL.Time) || !/^\d{8}T\d{6}Z$/.test(stamp.toICALString())) throw calendarMismatch();
      return stamp;
    },
  };
}

export type CalendarStep = CalendarRequest | ((fields: GeneratedEventFields) => CalendarRequest);

/** Each next request is bound to one enrollment and the exact preceding broker response.
 * No concurrent, repeated or skipped steps, including a second write after a failed one. */
export function authorizeCalendarSteps(steps: Generator<CalendarStep, void, string>, owner: string): DirectAuthorization {
  let next = steps.next();
  let pending: CalendarRequest | undefined;
  const authorize: DirectAuthorization = (method, params) => {
    if (method !== "direct.caldavOp" || next.done || pending) throw calendarMismatch();
    const effect = calendarEffect(params, owner);
    let expected: CalendarRequest;
    if (typeof next.value === "function") {
      if (params.method !== "PUT" || typeof params.body !== "string") throw calendarMismatch();
      expected = next.value(generatedFields(params.body, owner));
    } else expected = next.value;
    if (!isDeepStrictEqual(params, expected)) throw calendarMismatch();
    pending = expected;
    return effect;
  };
  authorize.observe = (method, params, result) => {
    if (method !== "direct.caldavOp" || !pending || !isDeepStrictEqual(params, pending)) throw calendarMismatch();
    if (!isRecord(result) || result.ok !== true || typeof result.body !== "string") return;
    if (pending.method === "GET" && result.status !== 200) return;
    if (pending.app === "caldav-calendar" && ["REPORT", "PROPFIND"].includes(pending.method) && result.status !== 207) return;
    next = steps.next(result.body);
    pending = undefined;
  };
  return authorize;
}
