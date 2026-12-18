import assert from "node:assert/strict";
import { it } from "node:test";
import { calendarEffect, isCalendarReadMethod } from "../server/connectors/direct/calendar-effect.ts";

const owner = "owner@example.test";
const organizer = "ORGANIZER:mailto:" + owner;
const guest = "ATTENDEE:mailto:guest@example.test";
const event = (...properties: string[]) => [
  "BEGIN:VEVENT", "UID:series", "DTSTAMP:20261201T090000Z", "DTSTART:20261214T090000Z",
  "SUMMARY:Planning", ...properties, "END:VEVENT",
].join("\r\n");
const resource = (...items: string[]) => [
  "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Fixture//EN", ...items, "END:VCALENDAR", "",
].join("\r\n");
const put = (body: string) => calendarEffect({ method: "PUT", body, effect: "read", op: "listEvents" }, owner);

it("classifies the actual CalDAV method and rejects unsupported requests", () => {
  for (const method of ["PROPFIND", "REPORT", "GET"]) {
    assert.ok(isCalendarReadMethod(method));
    assert.equal(calendarEffect({ method }, owner), "read");
  }
  assert.equal(calendarEffect({ method: "DELETE", effect: "read" }, owner), "delete");
  for (const method of ["POST", "MOVE", "PROPPATCH", "MKCALENDAR", "GET ", ["GET"], null, undefined]) {
    assert.throws(() => calendarEffect({ method }, owner), /disallowed CalDAV/);
  }
  assert.throws(() => calendarEffect({ method: "PUT" }, owner));
  assert.throws(() => put("é".repeat(1024 * 1024 + 1)), /2 MiB/);
});

it("distinguishes personal edits from invitations, replies and notifications on overridden occurrences", () => {
  const reminder = "BEGIN:VALARM\r\nACTION:DISPLAY\r\nDESCRIPTION:Notice\r\nTRIGGER:-PT5M\r\nEND:VALARM";
  assert.equal(put(resource(event("DESCRIPTION:ATTENDEE:mailto:guest@example.test", reminder))), "write");
  assert.equal(put(resource(event(organizer, guest))), "invite");
  assert.equal(put(resource(event("ORGANIZER:mailto:host@example.test", "ATTENDEE:mailto:" + owner))), "invite");
  const override = event("RECURRENCE-ID:20261221T090000Z", organizer, 'attend\r\n ee;CN="Team member":MAILTO:guest@example.test')
    .replace("DTSTART:20261214", "DTSTART:20261221");
  assert.equal(put(resource(event("RRULE:FREQ=WEEKLY", organizer), override)), "invite");
  for (const agent of ["NONE", "CLIENT"]) {
    assert.equal(put(resource(event(organizer, "ATTENDEE;SCHEDULE-AGENT=" + agent + ":mailto:guest@example.test"))), "write");
  }
  const self = resource(event(organizer, "ATTENDEE:mailto:" + owner));
  assert.equal(put(self), "write");
  assert.equal(calendarEffect({ method: "PUT", body: self, headers: { "If-None-Match": "*" } }, owner), "invite");
});

it("refuses to downgrade ambiguous or unsupported calendar delivery to a personal write", () => {
  for (const body of [
    resource(), resource(event(), event()), resource(event()) + resource(event()),
    resource(event(guest)), resource(event(organizer, organizer, guest)),
    resource(event(organizer, "ATTENDEE;CUTYPE=GROUP:mailto:group@example.test")),
    resource(event(organizer, 'ATTENDEE;SENT-BY="mailto:agent@example.test":mailto:guest@example.test')),
    resource(event(organizer, "ATTENDEE;SCHEDULE-AGENT=SERVER;SCHEDULE-AGENT=NONE:mailto:guest@example.test")),
    resource(event(organizer, "ATTENDEE;SCHEDULE-AGENT=UNKNOWN:mailto:guest@example.test")),
    resource(event(organizer, "ATTENDEE:urn:uuid:fixture")),
    resource(event(), event("RECURRENCE-ID:20261221T090000Z", organizer, guest).replace("UID:series", "UID:other")),
    resource(event("BEGIN:VALARM", "ACTION:EMAIL", guest, "END:VALARM")),
    resource(event()).replace("END:VEVENT", "END:VTODO"), resource("METHOD:REQUEST", event()),
    resource(event(), "BEGIN:VTODO", "UID:task", "END:VTODO"),
  ]) assert.throws(() => put(body), /Could not verify/);
});
