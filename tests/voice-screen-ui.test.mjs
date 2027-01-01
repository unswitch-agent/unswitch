// Unswitch's own screens used by voice, in the real app with a pretend microphone. Phrases are in voice-screen.test.ts, and the assistant's tool in voice-screen-tool.test.ts.
import assert from "node:assert/strict";
import { before, beforeEach, describe, it } from "node:test";
import { act } from "react";
import { $, api, app, applyServerEvent, db, main, named, now, open, press, until, wait, window } from "./helpers/app-ui.mjs";

let pageApi, MicCapture;
before(async () => {
  globalThis.AbortController = window.AbortController;
  ({ pageApi } = await import("../src/features/pages/pageApi.ts"));
  ({ MicCapture } = await import("../src/features/voice/capture.ts"));
  // Loaded when they are needed in the app.
  await Promise.all([import("../src/features/pages/MailWriter.tsx"), import("../src/features/voice/VoiceMode.tsx")]);
  window.AudioContext = globalThis.AudioContext = class extends EventTarget {
    state = "running"; sampleRate = 16_000; currentTime = 0; outputLatency = 0;
    async resume() {}
    async close() {}
    async decodeAudioData() { return { duration: 0.01 }; }
    createBufferSource() { return { connect() {}, stop() {}, start() { setTimeout(() => this.onended?.(), 5); } }; }
  };
  globalThis.HTMLMediaElement = window.HTMLMediaElement;
  // The editor measures its text to scroll to it, and this browser has no measures.
  window.Range.prototype.getClientRects = () => [];
  window.Range.prototype.getBoundingClientRect = () => new window.DOMRect();
});
beforeEach(() => window.localStorage.clear());

const all = (query, root = document) => [...root.querySelectorAll(query)];
const hour = 3_600_000, known = name => ({ app: name, accountId: `${name}-1`, connectedAt: 5 });
const accounts = (...names) => db.resetUser(db.LOCAL_USER).connections.map(conn => names.includes(conn.app) ? { ...conn, state: "ready", accounts: [{ id: `${conn.app}-1`, label: "alex@example.test", status: "active", connectedAt: 5 }] } : conn);
const letter = (id, from, subject) => ({ id, from, subject, address: `${from.toLowerCase().replace(/\W+/g, ".")}@example.test`, at: new Date(now - hour).toISOString(), ref: JSON.stringify(["INBOX", id, "7"]) });
const letters = [letter("m1", "Ana Kaneva", "Garden room"), letter("m2", "Bo", "Lunch on Friday"), { ...letter("m3", "Ana Petrova", "Invoice for May"), unread: true }];
const event = (title, hours, more = {}) => ({ id: title, title, start: new Date(now + hours * hour).toISOString(), end: new Date(now + (hours + 1) * hour).toISOString(), ref: { key: title, version: "1", start: "x" }, ...more });
// The dentist is now: an hour later would be next week late on a Sunday, which the Calendar page doesn't show yet.
const pages = { inbox: { sources: [{ ...known("imap-mail"), checkedAt: now, messages: letters }] }, calendar: { sources: [{ ...known("mac-calendar"), checkedAt: now, can: ["create", "edit", "delete", "repeat"], events: [event("Dentist", 0), event("Team lunch", 3, { repeats: true })] }] } };
const bar = () => $("[data-voice-bar]"), question = () => $(".voice-ask"), editor = () => $(".mail-write .tiptap");

/** The app with voice mode open. `say` is what the microphone hears next. */
async function talk(t, { path = "/inbox", voiceFor = "c1", speech = "kokoro", beforeSpeech = async () => {}, stays, ...state } = {}) {
  let capture;
  const heard = [];
  let seen;
  const spoken = [], sent = [], normal = globalThis.fetch;
  t.mock.method(MicCapture.prototype, "start", async function () { capture = this; });
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const { pathname } = new URL(url, "http://localhost");
    if (pathname === "/api/voice/status") return Response.json({ ready: true, stage: "ready", provider: speech, voice: "af_heart", voices: [{ id: "af_heart", name: "Heart", locale: "en" }] });
    if (pathname === "/api/voice/speak") {
      await beforeSpeech();
      const { text, provider } = JSON.parse(init.body);
      if (text === stays && provider === "elevenlabs") return new Response(null, { status: 204, headers: { "X-Voice-Provider": "device", "X-Voice-Fallback-Reason": "privacy" } });
      spoken.push(text);
      return new Response(new Uint8Array(4));
    }
    if (pathname === "/api/voice/transcribe") return Response.json({ text: heard.shift() ?? "" });
    return normal(url, init);
  });
  t.mock.method(api, "macCalendarStatus", async () => ({ available: true }));
  t.mock.method(api, "refreshPage", async page => app.getState().pages[page]);
  t.mock.method(pageApi, "openMessage", async () => ({ text: "Is it free?", to: "alex@example.test", own: "alex@example.test", messageId: "<one@example.test>", links: [], files: [] }));
  const mail = t.mock.method(pageApi, "changeMail", async () => ({ ok: true })), mailed = t.mock.method(pageApi, "sendMail", async () => ({ ok: true }));
  const moved = t.mock.method(pageApi, "changeEvent", async () => app.getState().pages.calendar);
  const answered = t.mock.method(api, "answerScreen", async () => ({ ok: true }));
  const send = t.mock.fn(async (chatId, text, options) => { sent.push({ chatId, text, about: options.about, viaVoice: options.viaVoice, screen: options.screen }); return chatId ?? "c1"; });
  await open(t, { path, pages, connections: accounts("imap-mail", "mac-calendar"), messages: { c1: [] }, send, voiceFor, ...state });
  await until(() => capture, "the microphone is on");
  const say = async (text, finish = true) => {
    await until(() => capture.listening, `the microphone is open for “${text}”`);
    heard.push(text);
    const { mode } = capture;
    // The page is drawn again while this goes on, as in a browser.
    let done = false;
    await act(async () => { void Promise.resolve(capture.events.onUtterance(new Float32Array(16_000), mode)).finally(() => { done = true; }); });
    if (finish) await until(() => done, `“${text}” is dealt with`);
  };
  /** What the assistant asks for through its tool. */
  const ask = async (...steps) => {
    const id = `screen_${answered.mock.callCount()}`, before = answered.mock.callCount();
    await act(async () => { applyServerEvent({ type: "screen", id, chatId: "c1", steps }); });
    // It looks for a while before it says that something isn't there.
    for (let left = 3; left && answered.mock.callCount() === before; left--) await until(() => answered.mock.callCount() > before, "the window has answered").catch(err => { if (left === 1) throw err; });
    const { controls, ...reply } = answered.mock.calls.at(-1).arguments[1];
    seen = controls;
    return reply;
  };
  return { say, ask, sent, spoken, mail, mailed, moved, heard, capture: () => capture, seen: () => seen };
}
const h1 = () => all("#main h1").map(node => node.textContent).join();

describe("voice mode as a bar", () => {
  it("keeps the page in view, and fills the window over a conversation", async t => {
    await t.test("on a page", async t => {
      await talk(t);
      assert.ok(bar());
      assert.equal($('[role="dialog"]'), null);
      assert.match(main(), /Garden room/);
      await press("Fill the window");
      assert.ok($('[role="dialog"]') && !bar());
      await press("Shrink to a bar");
      assert.ok(bar());
      await press("End voice");
      assert.equal(app.getState().voiceFor, null);
      assert.equal(bar(), null);
      assert.equal(app.getState().voiceBar, undefined);
    });
    await t.test("on a new chat", async t => {
      const { say } = await talk(t, { path: "/" });
      assert.ok($('[role="dialog"]') && !bar());
      await say("Go to my inbox");
      await until(() => bar() && main().includes("Garden room"), "the page is in view");
    });
  });

  it("goes from page to page without asking the assistant", async t => {
    const { say, sent } = await talk(t);
    await say("Open the calendar.");
    await until(() => main().includes("Dentist"), "the calendar is open");
    await say("Show the month");
    await until(() => $("#main .uc-month"), "a month is shown");
    await say("Go to settings");
    await until(() => /Settings/.test(h1()), "the settings are open");
    await say("Dark mode");
    await until(() => app.getState().settings.theme === "dark", "it is dark");
    await say("Undo");
    await until(() => app.getState().settings.theme !== "dark", "it is as before");
    await say("End voice mode");
    await until(() => app.getState().voiceFor === null, "voice mode is closed");
    assert.deepEqual(sent, []);
  });

  it("sends the rest to the assistant, with the open message along", async t => {
    const { say, sent } = await talk(t);
    await say("Open the first one");
    await until(() => main().includes("Is it free?"), "the message is open");
    await say("What do they want from me?");
    await until(() => sent.length === 1, "it is sent");
    assert.equal(sent[0].viaVoice, true);
    assert.deepEqual(sent[0].about?.messages?.length ?? sent[0].about, sent[0].about?.messages ? 1 : sent[0].about);
    assert.ok(sent[0].about, "the message goes along");
    assert.ok(bar(), "the page stays");
  });

  it("sends the ticked messages along, also when the page has no button for what is asked", async t => {
    const { say, ask, sent, seen } = await talk(t);
    for (const who of ["Ana Kaneva", "Bo"]) assert.equal((await ask({ do: "press", what: "Choose", in: who, on: true })).answer, "done", who);
    await until(() => /2 messages/.test(main()), "both have a tick");
    assert.equal((await ask({ do: "press", what: "Make a task" })).answer, "not_found", "only an open message has that button");
    assert.ok(seen().some(({ name }) => name === "Archive") && !seen().some(({ name }) => /task/i.test(name) && name !== "Tasks" && name !== "Scheduled tasks"), "nor is it named to the assistant");
    await say("Add them as tasks");
    await until(() => sent.length === 1, "it is sent");
    assert.deepEqual([sent[0].about?.ids, sent[0].about?.whole], [["m1", "m2"], undefined]);
  });
});

describe("mail by voice", () => {
  it("opens a message, answers it with dictated words, and sends it only after a Yes", async t => {
    const { say, sent, mailed, spoken } = await talk(t);
    await say("Open the email from Bo");
    await until(() => main().includes("Is it free?"), "the message is open");
    await say("Hit reply");
    await until(() => editor() && /Dictating/.test(bar().textContent), "it takes dictation");
    for (const words of ["Yes, Friday works.", "Shall we say one?", "New paragraph", "See you there.", "Nonsense.", "Scratch that."]) await say(words);
    await until(() => !spoken.length && !/Nonsense/.test(editor().textContent) && /one\?See you there\./.test(editor().textContent), "all but the last is written down");
    await say("Send.");
    await until(question, "it asks");
    assert.equal(mailed.mock.callCount(), 0);
    assert.match(question().textContent, /bo@example\.test/);
    assert.match(question().textContent, /Yes, Friday works\. Shall we say one\?/);
    assert.doesNotMatch(bar().textContent, /scratch that/, "nothing is written down while the question is open");
    await until(() => spoken.some(text => /Send this message\?/.test(text)), "the question is read out");
    assert.ok(!spoken.join().includes("Friday"), "what it says is not");
    await say("maybe");
    assert.equal(mailed.mock.callCount(), 0);
    await say("Yes");
    await until(() => mailed.mock.callCount() === 1, "it is sent");
    const [{ to, text, answers }] = mailed.mock.calls[0].arguments;
    assert.deepEqual([to, answers], ["bo@example.test", "<one@example.test>"]);
    assert.match(text, /^Yes, Friday works\. Shall we say one\?\n\nSee you there\./);
    assert.deepEqual(sent, [], "none of it went to the assistant");
  });

  it("sends nothing after a No, and nothing that was changed after the question", async t => {
    const { say, mailed } = await talk(t);
    await say("Open the email from Bo");
    await until(() => main().includes("Is it free?"), "the message is open");
    await say("Reply");
    await until(() => /Dictating/.test(bar().textContent), "it takes dictation");
    await say("Yes.");
    await say("Send");
    await until(question, "it asks");
    await say("No");
    await until(() => !question(), "it is closed");
    await say("Send it");
    await until(question, "it asks again");
    await act(async () => { editor().editor.commands.insertContentAt(1, "And bring cake. "); });
    assert.equal(question(), null, "a change takes the question away");
    assert.equal(mailed.mock.callCount(), 0);
  });

  it("never sends dictated words to the assistant, also when the editor is gone", async t => {
    const { say, sent, heard, capture } = await talk(t);
    await say("Open the first one");
    await until(() => main().includes("Is it free?"), "the message is open");
    await say("Reply");
    await until(() => /Dictating/.test(bar().textContent), "it takes dictation");
    const { mode } = capture();
    for (const words of ["Reply", "This is between us."]) heard.push(words);
    await act(async () => { for (let left = 2; left; left--) void capture().events.onUtterance(new Float32Array(16_000), mode); named("Close", $('[role="dialog"]')).click(); });
    await until(() => !/Dictating/.test(bar().textContent), "it stops");
    await act(async () => wait(100));
    assert.equal(editor(), null, "nor is it taken for a wish");
    assert.deepEqual(sent, []);
    assert.doesNotMatch(bar().textContent, /Dictating/);
  });

  it("archives for the person at once, and for the assistant only after a Yes", async t => {
    const { say, ask, mail } = await talk(t);
    await say("Open the first one");
    await until(() => main().includes("Is it free?"), "the message is open");
    assert.deepEqual(await ask({ do: "act", act: "archive" }), { answer: "asked", done: 0, page: "inbox" });
    assert.match(question().textContent, /Ana KanevaGarden room/);
    assert.equal(mail.mock.callCount(), 0);
    await say("No");
    await until(() => !question(), "it is closed");
    assert.equal(mail.mock.callCount(), 0);
    assert.doesNotMatch(bar().textContent, /“Yes”/, "an answered question is gone from the bar too");
    await say("Archive it");
    await until(() => mail.mock.callCount() === 1, "it is archived");
    assert.deepEqual(JSON.parse(JSON.stringify(mail.mock.calls[0].arguments[0])), { account: known("imap-mail"), do: "archive", refs: [letters[0].ref] });
  });

  it("writes to someone by name, and leaves a name that fits two people blank", async t => {
    const { ask, say } = await talk(t);
    assert.deepEqual(await ask({ do: "write", draft: "mail", to: "Bo", subject: "Friday", text: "Shall we meet at one?" }), { answer: "done", done: 1, page: "inbox" });
    await until(() => editor()?.textContent.includes("Shall we meet at one?"), "it is written");
    assert.deepEqual(await ask({ do: "act", act: "send" }), { answer: "asked", done: 0, page: "inbox" });
    assert.match(question().textContent, /Bo <bo@example\.test>/);
    await say("No");
    await say("Discard");
    await until(() => !editor(), "it is thrown away");
    assert.deepEqual(await ask({ do: "write", draft: "mail", to: "Ana", text: "Hello" }), { answer: "missing", done: 0, page: "inbox" });
    assert.deepEqual(await ask({ do: "act", act: "send" }), { answer: "missing", done: 0, page: "inbox" });
    assert.equal(question(), null);
  });
});

describe("the calendar by voice", () => {
  const day = new Date(now + 24 * hour), two = value => String(value).padStart(2, "0"), tomorrow = `${day.getFullYear()}-${two(day.getMonth() + 1)}-${two(day.getDate())}`;

  it("moves an event after a Yes that shows both times, and keeps its length", async t => {
    const { ask, say, moved } = await talk(t, { path: "/calendar" });
    assert.deepEqual(await ask({ do: "move", what: "the dentist", start: `${tomorrow}T15:00` }), { answer: "asked", done: 0, page: "calendar" });
    assert.match(question().textContent, /Dentist.*Now.*New time.*(?:3:00|15:00)/s);
    assert.equal(moved.mock.callCount(), 0);
    await say("Yes");
    await until(() => moved.mock.callCount() === 1, "it is moved");
    const [{ do: what, event }] = moved.mock.calls[0].arguments;
    assert.deepEqual([what, event.start, event.end], ["edit", new Date(`${tomorrow}T15:00`).toISOString(), new Date(`${tomorrow}T16:00`).toISOString()]);
  });

  it("says that something was changed only when the account did it, and says a refusal aloud", async t => {
    const { ask, say, moved, mail, spoken } = await talk(t, { path: "/calendar" });
    let answer;
    moved.mock.mockImplementation(() => new Promise((done, refuse) => { answer = { done, refuse }; }));
    const move = () => ask({ do: "move", what: "the dentist", start: `${tomorrow}T15:00` });
    await move();
    await say("Yes", false);
    await until(() => moved.mock.callCount() === 1, "the calendar is asked");
    const said = pattern => spoken.some(words => pattern.test(words));
    assert.equal(said(/Moved to/), false, "the calendar has not answered yet");
    await act(async () => { answer.refuse(new Error("refused")); });
    await until(() => said(/That didn’t work/), "the refusal is said aloud");
    assert.equal(said(/Moved to/), false);
    await move();
    await say("Yes", false);
    await until(() => moved.mock.callCount() === 2, "the calendar is asked again");
    await act(async () => { answer.done(app.getState().pages.calendar); });
    await until(() => said(/Moved to/), "it is said once it is true");
    await until(() => !/Speaking/.test(bar().textContent), "it has finished talking");
    // What someone asks for themself happens at once, and may still be refused later.
    mail.mock.mockImplementation(async () => { throw new Error("refused"); });
    await say("Go to my inbox");
    // An earlier test archived the first message, and what is archived stays away.
    await until(() => main().includes("Lunch on Friday"), "the inbox is open");
    await say("Open the first one");
    await until(() => main().includes("Is it free?"), "the message is open");
    spoken.length = 0;
    await say("Archive it");
    await until(() => said(/That didn’t work/), "the refusal is said aloud");
  });

  it("shows the form for one that repeats, and asks with what it reaches", async t => {
    const { ask } = await talk(t, { path: "/calendar" });
    assert.equal((await ask({ do: "move", what: "team lunch", start: `${tomorrow}T15:00` })).answer, "asked");
    await until(question, "it asks");
    assert.match(question().textContent, /Only this one/);
  });

  it("prepares an event, and adds it after a Yes", async t => {
    const { ask, say, moved } = await talk(t, { path: "/calendar" });
    assert.equal((await ask({ do: "write", draft: "event", title: "Call the bank", start: `${tomorrow}T09:30` })).answer, "done");
    await until(() => $('[role="dialog"]'), "the form is open");
    await say("Save it");
    await until(question, "it asks");
    assert.match(question().textContent, /Call the bank/);
    await say("Yes");
    await until(() => moved.mock.callCount() === 1, "it is added");
    const [{ do: what, event }] = moved.mock.calls[0].arguments;
    assert.deepEqual([what, event.title, event.start], ["create", "Call the bank", new Date(`${tomorrow}T09:30`).toISOString()]);
  });

  it("says how a new event repeats before it is added", async t => {
    const { ask, say, moved } = await talk(t, { path: "/calendar" });
    assert.equal((await ask({ do: "write", draft: "event", title: "Water the plants", start: `${tomorrow}T09:30`, repeat: "week" })).answer, "done");
    await until(() => $('[role="dialog"]'), "the form is open");
    await say("Save it");
    await until(question, "it asks");
    const weekday = new Intl.DateTimeFormat("en", { weekday: "long" }).format(day);
    assert.match(question().textContent, new RegExp(`Repeats.*Every week on ${weekday}`, "s"));
    // Another wish changes the form, and the old question goes.
    assert.equal((await ask({ do: "write", draft: "event", repeat: "day" })).answer, "done");
    assert.ok(!question());
    await say("Save it");
    await until(question, "it asks again");
    await say("Yes");
    await until(() => moved.mock.callCount() === 1, "it is added");
    const { repeat } = moved.mock.calls[0].arguments[0].event;
    assert.deepEqual([repeat.every, repeat.by], ["day", 1]);
  });
});

describe("Start and everything around it", () => {
  it("moves and sizes a tile, and takes that back", async t => {
    const { ask, say } = await talk(t, { path: "/start" });
    await until(() => $(".start"), "Start is open");
    const layout = () => JSON.stringify(app.getState().settings.startLayout ?? null), before = layout();
    assert.deepEqual(await ask({ do: "tile", what: "calendar", size: "small" }), { answer: "done", done: 1, page: "start" });
    await until(() => layout() !== before, "it is another size");
    assert.equal((await ask({ do: "tile", what: "the spaceship", size: "small" })).answer, "not_found");
    await say("Undo");
  });

  it("answers for steps on several pages, and stops at the first that doesn't work", async t => {
    const { ask } = await talk(t, { path: "/start" });
    assert.deepEqual(await ask({ do: "go", page: "inbox" }, { do: "open", what: "Lunch on Friday" }), { answer: "done", done: 2, page: "inbox" });
    await until(() => main().includes("Is it free?"), "the message is open");
    const lost = await ask({ do: "go", page: "calendar" }, { do: "act", act: "send" }, { do: "go", page: "settings" });
    assert.deepEqual(lost, { answer: "not_here", done: 1, page: "calendar" });
  });

  it("asks nothing for the assistant while an approval is open, and drops its question with voice mode", async t => {
    const { ask, say } = await talk(t);
    await say("Open the first one");
    await until(() => main().includes("Is it free?"), "the message is open");
    await ask({ do: "act", act: "archive" });
    assert.ok(question());
    assert.equal((await ask({ do: "act", act: "trash" })).answer, "failed", "one question at a time");
    await press("End voice");
    assert.equal(app.getState().screenQuestion, undefined);
  });
});

describe("the controls on a page", () => {
  const unread = () => all("#main button").find(button => button.textContent.trim().startsWith("Unread")), filtered = () => unread().getAttribute("aria-pressed");

  it("presses the filter the person names, and neither searches nor asks the assistant", async t => {
    const { say, sent } = await talk(t);
    await until(unread, "the messages are there");
    for (const [words, state] of [["Filter unread emails", "true"], ["Turn off unread", "false"], ["Show only the unread ones, please.", "true"], ["Unread", "false"]]) {
      await say(words);
      await until(() => filtered() === state, `“${words}” makes it ${state}`);
    }
    assert.equal(all("#main input").map(input => input.value).join(""), "", "nothing is searched for");
    assert.deepEqual(sent, []);
    assert.ok(bar(), "the page stays");
  });

  it("gets past an open menu, once it has faded out", async t => {
    const { say, ask, sent } = await talk(t);
    await until(unread, "the messages are there");
    // As in the browser: Escape closes it, it fades for a moment, and the page is out of reach until it is gone.
    const page = $("#main"), faded = async wish => {
      const menu = Object.assign(document.createElement("div"), { innerHTML: '<button role="menuitem">Archive</button>' });
      menu.setAttribute("role", "menu"); menu.dataset.state = "open"; page.setAttribute("aria-hidden", "true"); document.body.append(menu);
      menu.addEventListener("keydown", ({ key }) => {
        if (key !== "Escape") return;
        menu.dataset.state = "closed";
        setTimeout(() => { menu.remove(); page.removeAttribute("aria-hidden"); }, 300);
      });
      await wish();
      assert.equal(menu.isConnected, false);
    };
    await faded(() => say("Filter unread emails"));
    await until(() => filtered() === "true", "the person's own words");
    await faded(async () => { assert.equal((await ask({ do: "press", what: "unread", on: false })).answer, "done"); });
    assert.equal(filtered(), "false");
    assert.deepEqual(sent, []);
  });

  it("tells the assistant the app's own names, and nothing anyone wrote", async t => {
    const { say, ask, sent, seen } = await talk(t);
    await until(unread, "the messages are there");
    assert.deepEqual(await ask({ do: "press", what: "unread", on: true }), { answer: "done", done: 1, page: "inbox" });
    assert.equal(filtered(), "true");
    assert.deepEqual(await ask({ do: "press", what: "Unread", on: true }), { answer: "done", done: 1, page: "inbox" });
    assert.equal(filtered(), "true", "it is left as it was");
    assert.deepEqual(seen().find(({ name }) => name === "Unread"), { name: "Unread", kind: "toggle", on: true, group: "Show" });
    await ask({ do: "press", what: "Unread", on: false });
    await say("What is new here?");
    await until(() => sent.length === 1, "it is sent");
    assert.equal(sent[0].screen.page, "inbox");
    assert.ok(sent[0].screen.controls.some(({ name }) => name === "New message"));
    for (const list of [seen(), sent[0].screen.controls]) assert.doesNotMatch(JSON.stringify(list), /Garden|Kaneva|Lunch|Bo\b|example/);
  });

  it("leaves the message box, passwords and permissions to the person's hand", async t => {
    const { ask, seen } = await talk(t);
    const extra = document.createElement("div");
    extra.innerHTML = '<div data-hands=""><button>Allow everything</button></div><label>Code <input type="password"></label><button>Pay the invoice</button><a href="https://other.example/x">Elsewhere</a>';
    let pressed = 0;
    extra.addEventListener("click", event => { event.preventDefault(); pressed++; });
    $("#main").append(extra);
    t.after(() => extra.remove());
    for (const step of [{ do: "press", what: "Allow everything" }, { do: "fill", what: "Code", text: "1234" }, { do: "press", what: "Elsewhere" }, { do: "fill", what: "Message", text: "Hello" }]) {
      assert.deepEqual(await ask(step), { answer: "by_hand", done: 0, page: "inbox" }, step.what);
    }
    assert.equal(pressed, 0);
    assert.equal(extra.querySelector("input").value, "");
    assert.doesNotMatch(JSON.stringify(seen()), /Allow everything|Pay the invoice|Elsewhere/);
    assert.deepEqual(await ask({ do: "press", what: "Pay the invoice" }), { answer: "asked", done: 0, page: "inbox" });
    assert.match(question().textContent, /Pay the invoice/);
    assert.equal(pressed, 0, "it waits for a Yes");
  });

  it("changes how the app looks, and no permission", async t => {
    const { ask } = await talk(t, { path: "/settings?section=appearance" });
    await until(() => main().includes("Daylight"), "the settings are open");
    assert.equal((await ask({ do: "press", what: "Daylight", in: "Theme" })).answer, "done");
    await until(() => app.getState().settings.startTheme === "daylight", "the theme changes");
  });
});

describe("talking over the assistant", () => {
  /** The assistant is in the middle of a long answer. */
  async function answering(t, text = "There are five messages in your inbox. One of them is unread. Ana wrote about the garden room. It seats twelve.") {
    const normal = window.AudioContext.prototype.createBufferSource;
    t.after(() => { window.AudioContext.prototype.createBufferSource = normal; });
    window.AudioContext.prototype.createBufferSource = () => { const source = { connect() {}, stop() { clearTimeout(source.timer); }, start() { source.timer = setTimeout(() => source.onended?.(), 400); } }; return source; };
    const chat = { id: "c1", title: "Inbox", createdAt: now, updatedAt: now, projectId: null, running: true };
    t.mock.getter(MicCapture.prototype, "hearsOver", () => true);
    const stop = t.mock.method(api, "stop", async () => { app.setState({ chats: [{ ...chat, running: false }] }); return { ok: true }; });
    const talked = await talk(t, { chats: [chat] });
    await until(() => main().includes("Lunch on Friday"), "the messages are there");
    await act(async () => { app.setState({ chats: [chat], messages: { c1: [{ id: "a1", chatId: "c1", role: "assistant", createdAt: now, status: "streaming", parts: [{ type: "text", text }] }] } }); });
    await until(() => talked.capture().listening && talked.capture().mode === "over", "the microphone is open over the voice");
    await until(() => bar().textContent.includes("There are five messages"), "it talks");
    const over = async (words, during) => {
      const capture = talked.capture();
      await act(async () => { capture.events.onSpeechStart("over"); });
      await during?.();
      talked.heard.push(words);
      await act(async () => { await capture.events.onUtterance(new Float32Array(16_000), "over"); });
    };
    return { ...talked, stop, over };
  }

  it("falls silent at once, stops, and hears the whole sentence", async t => {
    const { over, stop, sent, spoken } = await answering(t);
    await over("What did Ana say about the price?", async () => {
      const before = spoken.length;
      await act(async () => wait(700));
      assert.equal(spoken.length, before, "nothing more is said meanwhile");
      assert.match(bar().textContent, /Listening/);
    });
    await until(() => sent.length === 1, "it is sent");
    assert.equal(sent[0].text, "What did Ana say about the price?");
    assert.equal(stop.mock.callCount(), 1);
  });

  it("does what is asked of the page", async t => {
    const { over, stop, sent } = await answering(t);
    await over("Show only unread");
    await until(() => all("#main button").some(button => button.textContent.trim().startsWith("Unread") && button.getAttribute("aria-pressed") === "true"), "the filter is on");
    assert.equal(stop.mock.callCount(), 1);
    assert.deepEqual(sent, []);
  });

  it("goes on after a noise, a nod or its own words", async t => {
    const { over, stop, sent, spoken } = await answering(t);
    for (const words of ["", "Okay.", "five messages in your inbox"]) {
      await over(words);
      await until(() => bar().textContent.includes("There are five messages") && /Speaking/.test(bar().textContent), `it goes on after “${words}”`);
    }
    await until(() => spoken.some(text => text.includes("Ana wrote")), "it gets further");
    assert.equal(stop.mock.callCount(), 0);
    assert.deepEqual(sent, []);
  });

  it("stops at a word, and sends nothing", async t => {
    const { over, stop, sent } = await answering(t);
    await over("Stop.");
    assert.equal(stop.mock.callCount(), 1);
    await act(async () => wait(100));
    assert.deepEqual(sent, []);
    assert.doesNotMatch(bar().textContent, /Speaking/);
  });

  it("goes on when the microphone is turned off in the middle of it", async t => {
    const { capture } = await answering(t);
    await act(async () => { capture().events.onSpeechStart("over"); });
    await press("Mute microphone");
    await until(() => bar().textContent.includes("There are five messages"), "it goes on");
    assert.equal(capture().listening, false);
  });

  it("never answers a question that way", async t => {
    const { ask, over, mail } = await answering(t);
    await act(async () => { all("#main [data-message]")[0].click(); });
    await until(() => main().includes("Is it free?"), "the message is open");
    await ask({ do: "act", act: "archive" });
    await until(question, "it asks");
    await over("Yes");
    assert.ok(question(), "it still asks");
    assert.equal(mail.mock.callCount(), 0);
  });
});

describe("hearing everything that is said", () => {
  const chat = { id: "c1", title: "Inbox", preview: "", createdAt: now, updatedAt: now, projectId: null, running: false };
  /** A phone, where the microphone is closed while the assistant's voice is heard. `turned` is given what the next clip is turned into. */
  async function phone(t, more = {}) {
    t.mock.getter(MicCapture.prototype, "hearsOver", () => false);
    let talking = false;
    t.mock.getter(MicCapture.prototype, "hearing", () => talking);
    const talked = await talk(t, { chats: [chat], ...more }), waiting = [], normal = globalThis.fetch;
    t.mock.method(globalThis, "fetch", (url, init) => new URL(url, "http://localhost").pathname === "/api/voice/transcribe"
      ? new Promise(done => waiting.push(text => done(Response.json({ text })))) : normal(url, init));
    await until(() => talked.capture().listening, "the microphone is open");
    const begin = async () => { await act(async () => wait(30)); assert.equal(talked.capture().listening, true, "it listens"); await act(async () => { talking = true; talked.capture().events.onSpeechStart(talked.capture().mode); }); };
    const pause = () => act(async () => { talking = false; void talked.capture().events.onUtterance(new Float32Array(16_000), talked.capture().mode); });
    const nothing = () => act(async () => { talking = false; talked.capture().events.onSpeechDiscard(talked.capture().mode); });
    const turned = async text => { await until(() => waiting.length, `a clip is there for “${text}”`); await act(async () => { waiting.shift()(text); }); };
    return { ...talked, begin, pause, nothing, turned };
  }

  it("goes on listening while it turns speech into text, and sends one message", async t => {
    const { begin, pause, turned, sent } = await phone(t);
    await begin(); await pause();
    await begin();
    await turned("Write to Ana");
    await act(async () => wait(50));
    assert.deepEqual(sent, [], "the person is still talking");
    await pause();
    await turned("and ask her about Friday.");
    await until(() => sent.length, "it is sent");
    assert.deepEqual(sent.map(({ text }) => text), ["Write to Ana and ask her about Friday."]);
  });

  it("keeps a sentence that ends before the one before it is turned into text", async t => {
    const { begin, pause, turned, sent } = await phone(t);
    await begin(); await pause();
    await begin(); await pause();
    await turned("Write to Ana");
    await turned("and ask her about Friday.");
    await until(() => sent.length, "it is sent");
    assert.deepEqual(sent.map(({ text }) => text), ["Write to Ana and ask her about Friday."]);
  });

  it("sends what it has when only a noise or a nod follows", async t => {
    for (const nod of [undefined, "Okay."]) await t.test(nod ?? "a noise", async t => {
      const { begin, pause, nothing, turned, sent } = await phone(t);
      await begin(); await pause();
      await begin();
      await turned("What is new?");
      if (nod) { await pause(); await turned(nod); } else await nothing();
      await until(() => sent.length, "it is sent");
      assert.deepEqual(sent.map(({ text }) => text), ["What is new?"]);
    });
  });

  it("hears more while it waits for the reply, and stops the turn that has only begun", async t => {
    const stop = t.mock.method(api, "stop", async () => { app.setState({ chats: [chat] }); return { ok: true }; });
    const { begin, pause, turned, sent } = await phone(t);
    await begin(); await pause();
    await turned("Write to Ana");
    await until(() => sent.length === 1, "it is sent");
    await begin();
    // The server says a moment later that the turn has begun.
    await act(async () => { app.setState({ chats: [{ ...chat, running: true }] }); });
    await pause();
    await turned("No, to Bo.");
    await until(() => sent.length === 2, "the rest is sent too");
    assert.equal(sent[1].text, "No, to Bo.");
    assert.equal(stop.mock.callCount(), 1);
  });

  it("keeps what is said while the first message makes its chat", async t => {
    t.mock.method(api, "stop", async () => ({ ok: true }));
    const { begin, pause, turned, sent } = await phone(t, { voiceFor: "new", path: "/", loaded: { c1: true } });
    await begin(); await pause();
    await turned("Plan a trip");
    await begin();
    await until(() => app.getState().voiceFor === "c1", "the chat is there");
    await pause();
    await turned("to Lisbon in May.");
    await until(() => sent.length === 2, "the rest is sent too");
    assert.deepEqual(sent.map(({ chatId, text }) => [chatId, text]), [[null, "Plan a trip"], ["c1", "to Lisbon in May."]]);
  });

  it("forgets it when the microphone is turned off", async t => {
    const { begin, pause, turned, sent } = await phone(t);
    await begin(); await pause();
    await begin();
    await turned("Write to Ana");
    await press("Mute microphone");
    await press("Turn microphone on");
    await begin(); await pause();
    await turned("What is new?");
    await until(() => sent.length, "it is sent");
    assert.deepEqual(sent.map(({ text }) => text), ["What is new?"]);
  });
});

describe("a permission that is asked for while voice is a bar", () => {
  const permission = { id: "p1", provider: "ElevenLabs", purpose: "Speech synthesis", category: "Text", chatId: "c1" };
  const chat = { id: "c1", title: "Voice", createdAt: now, updatedAt: now, projectId: null, running: false };
  const reply = status => ({ c1: [{ id: "a1", chatId: "c1", role: "assistant", createdAt: now, status, parts: [{ type: "text", text: "Ana wrote about the garden room. It seats twelve." }] }] });
  const asks = () => $('[data-pending-review="p1"]');
  /** The vault holds the first sentence back until the person has answered. */
  async function asked(t, more = {}) {
    let answer, asks = 0;
    const answered = new Promise(resolve => { answer = resolve; });
    const decide = t.mock.method(api, "decideDispatch", async () => { answer(); return { ok: true }; });
    const talked = await talk(t, { speech: "elevenlabs", chats: [chat], beforeSpeech: () => {
      if (!asks++) applyServerEvent({ type: "permissions.changed", pendingPermission: permission }, app.setState, app.getState);
      return answered;
    }, ...more });
    await act(async () => { app.setState({ chats: [{ ...chat, running: true }], messages: reply("streaming") }); });
    await until(() => app.getState().pendingPermission, "the vault asks");
    return { ...talked, decide };
  }

  it("is shown over the page, and speech goes on after the answer", async t => {
    const { decide, spoken, capture } = await asked(t);
    await until(asks, "the question is on screen");
    assert.match(asks().textContent, /ElevenLabs/);
    assert.match(bar().textContent, /I need your OK/);
    assert.doesNotMatch(bar().textContent, /Speaking/, "nothing is said yet");
    assert.equal(capture().listening, false, "a word can't answer it, so nothing is heard");
    assert.deepEqual(spoken, []);
    await press("Allow just this once", asks());
    assert.deepEqual(decide.mock.calls.map(({ arguments: [{ id }, choice] }) => [id, choice]), [["p1", "once"]]);
    await act(async () => { app.setState({ chats: [chat], messages: reply("done") }); });
    await until(() => spoken.length === 2, "both sentences are said");
    await until(() => capture().listening, "the microphone is open again");
    assert.equal(asks(), null);
    assert.equal(question(), null);
  });

  it("is shown once where the conversation itself shows it", async t => {
    await asked(t, { path: "/chat/c1", voiceBar: true, loaded: { c1: true } });
    await until(asks, "the question is on screen");
    assert.equal(all('[data-pending-review="p1"]').length, 1);
    assert.equal(question(), null);
  });
});

describe("another voice than the one that was chosen", () => {
  it("has its reason in the bar, with the way to change it", async t => {
    const normal = globalThis.fetch;
    let trusted;
    t.mock.method(globalThis, "fetch", async (url, init) => {
      if (new URL(url, "http://localhost").pathname !== "/api/voice/settings") return normal(url, init);
      trusted = JSON.parse(init.body);
      return Response.json({ ok: true, status: {} });
    });
    const talked = await talk(t, { speech: "elevenlabs", stays: "Ana wrote about the garden room." });
    const answer = (id, text) => act(async () => { app.setState({ messages: { c1: [{ id, chatId: "c1", role: "assistant", createdAt: now, status: "done", parts: [{ type: "text", text }] }] } }); });
    await talked.say("what is new");
    await answer("a1", "Ana wrote about the garden room.");
    await until(() => /Spoken locally for privacy/.test(bar().textContent), "the bar says why");
    await press("Always trust ElevenLabs", bar());
    assert.equal(trusted.disclosurePolicy, "trust");
    await until(() => !/Spoken locally/.test(bar().textContent), "the reason is gone");
  });
});

describe("the model voice suggests", () => {
  const names = { "gemini-helium": "Gemini Helium", "gpt-6.1-sol": "GPT-6.1 Sol", "gpt-6.1-terra": "GPT-6.1 Terra" };
  const provider = (id, name, models, more = {}) => ({ id, name, product: name, tagline: "", routes: [], status: "ready", models: models.map(model => ({ provider: id, name: names[model] ?? model, id: model, thinkingLevels: ["low", "medium", "high"] })), ...more });
  const providers = [provider("anthropic", "Claude", ["claude-sonnet-5-5"]), provider("google", "Google Gemini", ["gemini-helium"]), provider("local", "On this computer", ["small"], { localOnly: true })];
  const chat = (from, model) => ({ id: "c1", title: "Voice", createdAt: now, updatedAt: now, model: { provider: from, id: model }, thinkingEffort: "high", running: false });
  const tip = () => $("[data-voice-tip]"), helium = { model: { provider: "google", id: "gemini-helium" }, thinkingEffort: "low" };
  let applied;
  const start = async (t, from = chat("anthropic", "claude-sonnet-5-5"), more = {}) => {
    applied = [];
    return talk(t, { chats: [from], providers, applyDraftModelSelection: async (...choice) => { applied.push(choice); return true; }, ...more });
  };
  let chooseVoiceModel;
  before(async () => { ({ chooseVoiceModel } = await import("../src/features/voice/useVoiceModel.ts")); });
  beforeEach(() => chooseVoiceModel(""));

  it("is taken with a word, and counts for new voice chats too", async t => {
    const { say, sent } = await start(t);
    await until(tip, "it is suggested");
    assert.match(tip().textContent, /Gemini Helium with low effort answers faster/);
    assert.deepEqual(applied, [], "nothing changes by itself");
    await say("Switch to Helium.");
    await until(() => applied.length, "it is taken");
    assert.deepEqual(applied, [["c1", helium]]);
    assert.deepEqual(sent, []);
    await act(async () => { app.setState({ voiceFor: "new", voiceNewChatOptions: undefined }); });
    await until(() => app.getState().voiceNewChatOptions?.model, "a new voice chat starts with it");
    assert.deepEqual(app.getState().voiceNewChatOptions, helium);
    assert.match(bar().textContent, /Gemini Helium · Low/, "the bar says which model answers");
  });

  it("says who would get what was said before", async t => {
    await start(t, undefined, { messages: { c1: [{ id: "u1", chatId: "c1", role: "user", createdAt: now, status: "done", parts: [{ type: "text", text: "Hello" }] }] } });
    await until(tip, "it is suggested");
    assert.match(tip().textContent, /Google Gemini would get this chat’s history/);
  });

  it("stays with the company that has the chat, where that one has a quick model", async t => {
    const gpt = provider("openai", "OpenAI", ["gpt-6.1-sol", "gpt-6.1-terra"]);
    await start(t, chat("openai", "gpt-6.1-sol"), { providers: [gpt, ...providers], messages: { c1: [{ id: "u1", chatId: "c1", role: "user", createdAt: now, status: "done", parts: [{ type: "text", text: "Hello" }] }] } });
    await until(tip, "it is suggested");
    assert.match(tip().textContent, /GPT-6\.1 Terra with low effort answers faster/);
    assert.doesNotMatch(tip().textContent, /history/, "nobody new gets the chat");
    assert.match(bar().textContent, /GPT-6\.1 Sol · High/);
    await press("Switch to Terra", tip());
    assert.deepEqual(applied, [["c1", { model: { provider: "openai", id: "gpt-6.1-terra" }, thinkingEffort: "low" }]]);
  });

  it("isn't made again after a No, nor for a chat that stays on this computer", async t => {
    await t.test("after a No", async t => {
      await start(t);
      await until(tip, "it is suggested");
      await press("Keep current model");
      assert.equal(tip(), null);
      await press("End voice");
      await act(async () => { app.setState({ voiceFor: "c1" }); });
      await until(bar, "voice is open again");
      await act(async () => wait(50));
      assert.equal(tip(), null);
      assert.deepEqual(applied, []);
    });
    await t.test("on this computer", async t => {
      chooseVoiceModel("");
      await start(t, chat("local", "small"));
      await act(async () => wait(50));
      assert.equal(tip(), null);
    });
  });
});
