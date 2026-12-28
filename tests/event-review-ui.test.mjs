// The vault's own card for a calendar change, as the window draws it: in words first, with the exact request one press away.
import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { labelsForLocale } from "../shared/messages.ts";
import { translate } from "../src/locales/index.ts";

const times = { start: "2037-01-22T13:00:00.000Z", end: "2037-01-22T13:45:00.000Z" }, later = { start: "2037-01-26T13:00:00.000Z", end: "2037-01-26T13:45:00.000Z" };
const request = 'Account operation · invite\n\n{"account":"owner@example.test","request":{"method":"PUT","body":"BEGIN:VCALENDAR"}}';
const notes = "Bring the drawings. ".repeat(60).trim();
const card = {
  id: "event", provider: "Unswitch", purpose: "Review", category: request, onceOnly: true,
  event: { account: "owner@example.test", clock: "Europe/Berlin", events: [
    { does: "editAll", lines: [{ name: "event", text: "Design review" }, { name: "oldTime", times, first: true }, { name: "newTime", times: later, first: true }, { name: "newPlace", text: "" },
      { name: "newNotes", text: notes }, { name: "removes", text: "RRULE:FREQ=WEEKLY" }, { name: "adds", text: "RRULE:FREQ=DAILY" }, { name: "adds", text: "TRANSP:OPAQUE" }, { name: "update", text: "ana@example.test" }] },
    { does: "deleteOne", unchecked: true, lines: [{ name: "when", times }, { name: "cancellation", count: 3 }] },
  ] },
};
/** A request to Composio can hold several operations, for more than one account. */
const hosted = {
  id: "hosted", provider: "Unswitch", purpose: "Review", category: 'Composio · change or unverified operation\n\n{"calls":[]}', onceOnly: true,
  event: { clock: "Europe/Berlin", events: [
    { does: "invite", account: "owner@example.test", lines: [{ name: "event", text: "Kickoff" }, { name: "when", times }, { name: "guests", text: "ana@example.test" }, { name: "calendar", text: "Team (team@group.calendar.example)" },
      { name: "also", text: 'visibility: "private"' }, { name: "also", text: "guestsCanModify: true" }] },
    { does: "editAny", unchecked: true, lines: [{ name: "calendar", text: "primary" }, { name: "also", text: 'event_id: "abc123"' }] },
    { does: "other", operation: "GMAIL_SEND_EMAIL", lines: [{ name: "also", text: 'subject: "Kickoff"' }] },
    { does: "other", operation: "GMAIL_LIST_LABELS", lines: [] },
  ] },
};
const words = {
  en: ["Thursday, January 22, 2037, 2:00 to 2:45 PM (first of the series)", "Monday, January 26, 2037, 2:00 to 2:45 PM (first of the series)", "Left empty", "3 people"],
  "pt-BR": ["quinta-feira, 22 de janeiro de 2037, das 14:00 às 14:45 (primeiro da série)", "segunda-feira, 26 de janeiro de 2037, das 14:00 às 14:45 (primeiro da série)", "Fica em branco", "3 pessoas"],
  bg: ["четвъртък, 22 януари 2037 г., от 14:00 до 14:45 ч. (първото от поредицата)", "понеделник, 26 януари 2037 г., от 14:00 до 14:45 ч. (първото от поредицата)", "Остава празно", "3 души"],
};

test("the vault's card says what happens to an event in the person's language, on the computer's clock", async t => {
  // This window is on another clock than the computer.
  const { TZ } = process.env;
  process.env.TZ = "America/New_York";
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
  for (const key of ["window", "document", "EventTarget", "Element", "HTMLElement", "HTMLButtonElement", "HTMLInputElement", "Node", "Event", "getComputedStyle", "localStorage"]) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  const { PendingPermission } = await import("../src/features/chat/DispatchPermissions.tsx");
  const { api } = await import("../src/lib/api.ts");
  const { useApp } = await import("../src/lib/store.ts");
  const { loadCatalog } = await import("../src/locales/index.ts");
  const root = createRoot(document.getElementById("root"));
  t.after(async () => { await act(async () => root.unmount()); window.close(); if (TZ === undefined) delete process.env.TZ; else process.env.TZ = TZ; });
  // Each press comes a second after the last one, so none is taken for a double click.
  let presses = 0;
  const clock = performance.now;
  t.mock.method(performance, "now", () => clock.call(performance) + presses * 1_000);
  const answers = [];
  t.mock.method(api, "decideDispatch", async (permission, action) => { answers.push([permission, action]); return { ok: true }; });
  const text = el => el.textContent.replace(/\s/g, " ");
  const button = label => [...document.querySelectorAll("button")].find(el => el.textContent === label);
  for (const [locale, [was, now, empty, people]] of Object.entries(words)) {
    await loadCatalog(locale);
    const labels = labelsForLocale(locale), say = key => translate(locale, key), pending = { ...structuredClone(card), id: locale };
    await act(async () => {
      useApp.setState(s => ({ settings: { ...s.settings, locale }, pendingPermission: pending }));
      root.render(createElement(PendingPermission));
    });
    assert.deepEqual([...document.querySelectorAll("h3")].map(text), [labels["connector.calendar.editAll"], say("dispatch.event.deleteOne")]);
    const rows = [...document.querySelectorAll("dl")].map(list => [...list.querySelectorAll("dt")].map(name => [text(name), name.nextElementSibling]));
    const calendar = name => labels["connector.calendar." + name];
    assert.deepEqual(rows.map(list => list.map(([name, value]) => [name, text(value)])), [
      [[calendar("event"), "Design review"], [calendar("oldTime"), was], [calendar("newTime"), now], [calendar("newPlace"), empty], [calendar("newNotes"), notes], [calendar("update"), "ana@example.test"],
        [say("dispatch.event.removes"), "RRULE:FREQ=WEEKLY"], [say("dispatch.event.adds"), "RRULE:FREQ=DAILY TRANSP:OPAQUE"]],
      [[calendar("when"), was.replace(/ \([^)]*\)$/, "")], [calendar("cancellation"), people], [labels["connector.review.account"], "owner@example.test"]],
    ]);
    // Long text scrolls in a box of its own, which the keyboard reaches too.
    assert.ok(rows[0][4][1].querySelector("[tabindex='0'].overflow-y-auto"));
    assert.equal(document.body.textContent.split(say("dispatch.event.unchecked")).length, 2, "said once, for the event it is about");
    assert.ok(!document.body.textContent.includes("BEGIN:VCALENDAR"));
    await act(async () => button(say("parts.approval.showEverything")).click());
    assert.equal(document.querySelector("pre").textContent, request);
    const hide = button(say("parts.approval.hideFull"));
    assert.equal(hide.getAttribute("aria-expanded"), "true");
    assert.equal(document.getElementById(hide.getAttribute("aria-controls")), document.querySelector("pre"));
    await act(async () => hide.click());
    assert.equal(document.querySelector("pre"), null);
    // It is a one-time yes to the card exactly as the vault made it.
    assert.equal(document.querySelector("input[type=checkbox]"), null);
    presses++;
    await act(async () => button(say("web.permissions.once")).click());
    assert.deepEqual(answers.at(-1), [{ ...card, id: locale }, "once"]);
    await act(async () => useApp.setState({ pendingPermission: structuredClone({ ...hosted, id: "hosted-" + locale }) }));
    const other = say("dispatch.event.other"), also = say("dispatch.event.also"), account = labels["connector.review.account"];
    assert.ok(other.includes("{name}") && new Set([other, also, say("dispatch.event.editAny")]).size === 3);
    assert.deepEqual([...document.querySelectorAll("h3")].map(text), [calendar("invite"), say("dispatch.event.editAny"), other.replace("{name}", "GMAIL_SEND_EMAIL"), other.replace("{name}", "GMAIL_LIST_LABELS")]);
    assert.deepEqual([...document.querySelectorAll("dl")].map(list => [...list.querySelectorAll("dt")].map(name => [text(name), text(name.nextElementSibling)])), [
      [[calendar("event"), "Kickoff"], [calendar("when"), was.replace(/ \([^)]*\)$/, "")], [calendar("guests"), "ana@example.test"], [calendar("calendar"), "Team (team@group.calendar.example)"],
        [also, 'visibility: "private" guestsCanModify: true'], [account, "owner@example.test"]],
      [[calendar("calendar"), "primary"], [also, 'event_id: "abc123"']], [[also, 'subject: "Kickoff"']], [],
    ]);
  }
  assert.equal(answers.length, 3);
});
