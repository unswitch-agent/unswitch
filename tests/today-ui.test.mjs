import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as el } from "react";

// Styles are the browser's business.
registerHooks({ load: (url, context, next) => url.endsWith(".css") ? { format: "module", source: "", shortCircuit: true } : next(url, context) });

function setupDom() {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost/today", pretendToBeVisual: true });
  for (const key of [
    "window", "document", "EventTarget", "Element", "DocumentFragment", "HTMLElement", "HTMLInputElement", "HTMLTextAreaElement", "HTMLFormElement", "HTMLButtonElement", "HTMLSelectElement", "Node", "NodeFilter",
    "MutationObserver", "CustomEvent", "Event", "KeyboardEvent", "MouseEvent", "PointerEvent",
    "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "localStorage",
  ]) {
    if (window[key] !== undefined) {
      Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
    }
  }
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  Element.prototype.scrollIntoView ??= () => {};
  Element.prototype.scrollTo ??= () => {};
  globalThis.PointerEvent ??= window.PointerEvent ?? window.MouseEvent;
  window.matchMedia ??= () => ({
    matches: false,
    media: "",
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return false;
    },
  });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  return window;
}

function setInputValue(input, value) {
  const proto = Object.getPrototypeOf(input);
  const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
  descriptor.set.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

const window = setupDom();
const { Tooltip } = await import("radix-ui");
const { MemoryRouter, Route, Routes } = await import("react-router");
const { createRoot } = await import("react-dom/client");
const { api } = await import("../src/lib/api.ts");
const { useApp } = await import("../src/lib/store.ts");
const { applyServerEvent } = await import("../src/lib/events.ts");
const { TodayPage } = await import("../src/features/today/TodayPage.tsx");
const { TodaySettingsSection } = await import("../src/features/today/TodaySettings.tsx");
const { NoteSideDrawer } = await import("../src/features/notes/NoteSideDrawer.tsx");
const { SpeechPlayer } = await import("../src/features/voice/player.ts");
const { useTodayAlerts } = await import("../src/features/today/useTodayAlerts.ts");
const { STORAGE_KEYS, writeFlag } = await import("../src/lib/storage.ts");

const account = { app: "gmail", accountId: "mail-primary", connectedAt: 10 };
const gmail = {
  name: "Gmail", app: "gmail", state: "ready", access: "write", connector: "composio",
  accounts: [{ id: account.accountId, connectedAt: account.connectedAt, composioId: "ca_gmail_primary", status: "active", label: "sender@example.test" }],
};
const setup = {
  summary: { enabled: false, paused: false, unread: 0, revision: 1, running: false },
  settings: {
    enabled: false, paused: false, accounts: [], projectIds: [], notes: false, memory: false, model: null, notifications: false,
    briefTime: "08:30", days: [1, 2, 3, 4, 5], startTime: "09:00", endTime: "18:00", intervalMinutes: 120, reminderMinutes: 15,
  },
  items: [], goals: [], runs: [],
};
const enabled = {
  ...setup,
  summary: { ...setup.summary, enabled: true, revision: 2 },
  settings: { ...setup.settings, enabled: true, accounts: [account], notes: true },
};

const select = query => {
  const node = document.querySelector(query);
  assert.ok(node, "Missing control " + query);
  return node;
};
const button = label => {
  const node = [...document.querySelectorAll("button")].find(b => b.textContent === label);
  assert.ok(node, "Missing button " + label);
  return node;
};
const click = label => act(async () => button(label).click());
const fill = (id, value) => act(async () => setInputValue(select(id), value));
const receive = today => act(async () => applyServerEvent({ type: "today", today }, useApp.setState, useApp.getState));

function Alerts() {
  useTodayAlerts();
  return null;
}

async function mount(t, snapshot, Component = TodayPage) {
  const previous = useApp.getState();
  const root = createRoot(select("#root"));
  useApp.setState({
    today: snapshot.summary, connections: [gmail], toast() {},
    settings: { ...previous.settings, locale: "en", scheduledConnectors: { gmail: true, composio: true, notes: true } },
  });
  t.after(async () => {
    await act(async () => root.unmount());
    useApp.setState(previous);
    localStorage.clear();
  });
  await act(async () => root.render(el(Tooltip.Provider, null,
    el(MemoryRouter, { initialEntries: ["/today"] },
      el(Routes, null,
        el(Route, { path: "/today", element: el(Component) }),
        el(Route, { path: "/chat/handoff", element: el("p", null, "Chat opened") }),
      ),
    ),
  )));
}

describe("Today", () => {
  for (const active of [true, false]) it("shows a private draft once before the brief with Today " + (active ? "on" : "off"), async t => {
    const data = active ? enabled : setup;
    const text = "## Open decisions\nChoose a date\n## Highlights\nDraft ready\n## Next steps\nConfirm";
    const occurrence = { jobId: "job", runId: "run", state: "waiting-approval", revision: 3, createdAt: 1, activeMs: 0, waitingMs: 0 };
    const snapshot = {
      ...data, settings: { ...data.settings, projectIds: ["proj-a"] },
      items: [{ id: "brief", kind: "brief", title: "Morning briefing", status: "open", detail: "Prepare", sources: [], createdAt: 1 }],
      jobs: {
        definitions: [{ jobId: "job", title: "Weekly project update", origin: "chat", projectId: null }],
        occurrences: [occurrence, occurrence], effects: [],
        reviews: [{ runId: "run", reviewId: "review", stepId: "weekly-private-review", state: "pending",
          proposedOperation: { operationClass: "local-pure", payloadPreview: text, destination: "Private draft in Today" } }],
      },
    };
    t.mock.method(api, "today", async () => snapshot);
    const calls = [];
    t.mock.method(globalThis, "fetch", async (url, init) => {
      if (init.method === "POST" && url.includes("/jobs/")) calls.push([url, JSON.parse(init.body)]);
      return Response.json({});
    });
    await mount(t, snapshot);
    const page = document.body.textContent;
    assert.equal(page.split("Weekly project update").length, 2);
    assert.match(page, /Nothing will be sent/);
    assert.doesNotMatch(page, /No decisions waiting/);
    const review = button("Keep private draft").closest("details");
    assert.equal(review.open, false);
    assert.deepEqual(calls, []);
    await act(async () => {
      const toggled = new Promise(resolve => review.addEventListener("toggle", resolve, { once: true }));
      review.querySelector("summary").click();
      await toggled;
    });
    assert.equal(review.open, true);
    assert.equal(review.querySelector("pre").textContent, text);
    assert.ok(button("Cancel job"));
    assert.deepEqual(calls.splice(0), [["/api/jobs/run/reviews/review/displayed", {}]]);
    if (active) {
      assert.match(review.closest("section").querySelector("h2").textContent, /Needs you1/);
      assert.ok(page.indexOf("Morning briefing") > page.indexOf("Weekly project update"));
      await act(async () => useApp.setState({ projects: [{ id: "proj-a", name: "Project A" }] }));
      await fill('select[aria-label="Projects"]', "proj-a");
      assert.doesNotMatch(document.body.textContent, /Weekly project update/);
      assert.match(document.body.textContent, /No decisions waiting/);
    } else {
      await click("Keep private draft");
      assert.equal(calls.length, 1);
      const [url, body] = calls[0];
      assert.equal(url, "/api/jobs/run/decision");
      assert.equal(body.choice, "approve");
      assert.equal(body.expectedRevision, 3);
      assert.equal(body.reviewId, "review");
    }
  });

  it("keeps Outlook calendar and mailbox targets separate when creating a watch", async t => {
    const { TriggersPanel } = await import("../src/features/today/TriggersPanel.tsx");
    const requests = [];
    t.mock.method(globalThis,"fetch",async (_url,init) => {
      requests.push(JSON.parse(init.body));
      return new Response("{}",{headers:{"Content-Type":"application/json"}});
    });
    await mount(t, enabled, () => el(TriggersPanel,{triggers:[],onChanged:()=>{}}));
    await act(async () => useApp.setState({connections:[{...gmail,app:"outlook",name:"Outlook",
      accounts:[{...gmail.accounts[0],id:"work",composioId:"ca_outlook_primary"}]}]}));
    const source = select('select[aria-label="Watch source"]');
    for (const [kind,target] of [["Event moves","calendar-event"],["New replies","conversation"]]) {
      await act(async () => {
        source.value = [...source.options].find(o => o.textContent.endsWith(kind)).value;
        source.dispatchEvent(new Event("change",{bubbles:true}));
      });
      assert.equal(select("input[maxlength]").value,"");
      await fill("input[maxlength]",target);
      await click("Add watch");
    }
    assert.deepEqual(requests.map(r => [r.sourceKind,r.scope]),[
      ["calendar-event-moved",{app:"outlook",connectedAt:10,calendarAccountId:"work",calendarEventId:"calendar-event"}],
      ["mail-thread-reply",{app:"outlook",connectedAt:10,mailAccountId:"work",mailThreadId:"conversation"}],
    ]);
  });

  it("starts disabled, validates the schedule and opts into only selected enrollments", async t => {
    let snapshot = setup;
    t.mock.method(api, "today", async () => snapshot);
    const update = t.mock.method(api, "updateToday", async settings => (snapshot = { ...enabled, settings }));
    await mount(t, setup);
    assert.ok(button("Turn on Today").disabled);
    await act(async () => select('input[type="checkbox"]').click());
    assert.ok(!button("Turn on Today").disabled);
    await fill("#today-interval", "14");
    assert.ok(button("Turn on Today").disabled);
    await fill("#today-interval", "45");
    await fill("#today-endTime", "08:00");
    assert.ok(button("Turn on Today").disabled);
    await fill("#today-endTime", "18:00");
    await click("Turn on Today");
    assert.deepEqual(update.mock.calls[0].arguments, [
      { ...setup.settings, enabled: true, intervalMinutes: 45, accounts: [account] }, 1,
    ]);
    assert.ok(button("Check now"));
    assert.ok(button("New goal"));
  });

  it("saves IMAP and Mac Calendar without carrying over unavailable sources or selecting a replacement", async t => {
    const mail = { app: "imap-mail", accountId: "mail-work", connectedAt: 22 };
    const calendar = { app: "mac-calendar", accountId: "calendar-work", connectedAt: 23 };
    const snapshot = { ...enabled, settings: {
      ...enabled.settings, notes: false, projectIds: ["removed-project"],
      accounts: [account, { ...mail, connectedAt: 11 }],
    } };
    t.mock.method(api, "today", async () => snapshot);
    const update = t.mock.method(api, "updateToday", async settings => ({ ...snapshot, settings }));
    await mount(t, snapshot, TodaySettingsSection);
    await act(async () => useApp.setState({
      connections: [mail, calendar].map(a => ({
        app: a.app, name: a.app, state: "ready", connector: "direct", readPolicy: "chat",
        accounts: [{ id: a.accountId, connectedAt: a.connectedAt, label: "Work", status: "active" }],
      })),
    }));
    const [imap, mac] = document.querySelectorAll('label input[type="checkbox"]');
    assert.equal(imap.checked, false);
    assert.ok(button("Save").disabled, "only stale sources remain");
    await act(async () => imap.click());
    await act(async () => mac.click());
    assert.match(document.body.textContent, /saving.*unavailable/i);
    await click("Save");
    assert.deepEqual(update.mock.calls[0].arguments, [
      { ...snapshot.settings, accounts: [mail, calendar], projectIds: [] }, snapshot.summary.revision,
    ]);
  });

  it("requires a reviewed goal and an exact recipient, and blocks submission if the sources change", async t => {
    let snapshot = enabled;
    t.mock.method(api, "today", async () => snapshot);
    const create = t.mock.method(api, "createGoal", async () => enabled);
    await mount(t, enabled);
    await click("New goal");
    assert.ok(button("Review").disabled);
    await fill("#goal-objective", "Prepare the report");
    await fill("#goal-steps", "Check messages\n\nPlan reply");
    await fill("#goal-action", "notes");
    await fill("#goal-target", "../private.md");
    assert.ok(button("Review").disabled);
    await fill("#goal-action", JSON.stringify(["gmail", account.accountId]));
    await fill("#goal-target", "first@example.test, extra@example.test");
    assert.ok(button("Review").disabled);
    await fill("#goal-target", "first@example.test");
    await click("Review");
    assert.equal(create.mock.callCount(), 0);
    assert.match(select('[role="dialog"]').textContent, /first@example.test/);
    await click("Start goal");
    assert.deepEqual(create.mock.calls[0].arguments, [{
      objective: "Prepare the report", steps: ["Check messages", "Plan reply"], projectId: null, deadline: undefined,
      action: { kind: "send", app: "gmail", accountId: account.accountId, target: "first@example.test" },
    }, 2]);
    await click("New goal");
    await fill("#goal-objective", "Check my inbox");
    await click("Review");
    snapshot = { ...enabled, summary: { ...enabled.summary, revision: 3 }, settings: { ...enabled.settings, notes: false } };
    await receive(snapshot.summary);
    assert.ok(button("Start goal").disabled);
    assert.match(select('[role="dialog"]').textContent, /sources changed/);
  });

  it("offers each writable direct mailbox by label and keeps the reviewed sender account", async t => {
    const accounts = ["work", "personal"].map(alias => ({
      id: "mail-" + alias, label: alias + "@example.test", alias, status: "active", connectedAt: 11,
    }));
    const app = "imap-mail";
    const choices = accounts.map(a => ({ app, accountId: a.id, connectedAt: a.connectedAt }));
    const snapshot = { ...enabled, settings: { ...enabled.settings, accounts: choices } };
    t.mock.method(api, "today", async () => snapshot);
    const create = t.mock.method(api, "createGoal", async () => snapshot);
    await mount(t, snapshot);
    await act(async () => useApp.setState({
      connections: [{ app, name: "IMAP / SMTP", state: "ready", access: "write", connector: "direct", accounts }],
      settings: { ...useApp.getState().settings, scheduledConnectors: { [app]: true, notes: true } },
    }));
    await click("New goal");
    for (const a of accounts) assert.ok(select("#goal-action").textContent.includes(a.label));
    await fill("#goal-objective", "Prepare a report");
    const accountId = accounts[1].id;
    await fill("#goal-action", JSON.stringify([app, accountId]));
    await fill("#goal-target", "first@example.test");
    await click("Review");
    assert.ok(select('[role="dialog"]').textContent.includes(accounts[1].label));
    await click("Start goal");
    assert.deepEqual(create.mock.calls[0].arguments[0].action, { kind: "send", app, accountId, target: "first@example.test" });
  });

  it("reloads after errors and paired updates, snoozes, restores and hands an item to a new chat", async t => {
    let snapshot;
    const item = { id: "item", title: "Request", detail: "Join the review", kind: "decision", status: "open", createdAt: 1, chatId: "source", sources: [] };
    t.mock.method(api, "today", async () => {
      if (!snapshot) throw new Error("offline");
      return snapshot;
    });
    const change = t.mock.method(api, "updateTodayItem", async (_id, command, revision, until) => {
      snapshot = { ...snapshot, items: [{ ...item, snoozedUntil: until }], summary: { ...enabled.summary, revision: revision + 1 } };
      return command === "discuss" ? { ...snapshot, chatId: "handoff" } : snapshot;
    });
    await mount(t, enabled);
    snapshot = enabled;
    await click("Try again");
    assert.ok(button("Check now"));
    snapshot = { ...enabled, summary: { ...enabled.summary, revision: 3, unread: 1 }, items: [item] };
    await receive(snapshot.summary);
    await receive(enabled.summary);
    assert.equal(useApp.getState().today.revision, 3, "late events cannot roll back a newer snapshot");
    const now = Date.now();
    await act(async () => select('button[aria-label="More item actions"]').dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" })));
    const snoozeMenuItem = [...document.querySelectorAll('[role="menuitem"]')].find(el => el.textContent?.includes("Snooze 1 h"));
    assert.ok(snoozeMenuItem, "Snooze 1 h must be in ··· menu");
    await act(async () => snoozeMenuItem.click());
    const args = change.mock.calls[0].arguments;
    assert.deepEqual(args.slice(0, 3), ["item", "snooze", 3]);
    assert.ok(args[3] >= now + 3_600_000 && args[3] <= Date.now() + 3_600_000);
    await click("Restore");
    await click("Discuss");
    assert.deepEqual(change.mock.calls.slice(1).map(c => c.arguments.slice(0, 3)), [["item", "restore", 4], ["item", "discuss", 5]]);
    assert.match(document.body.textContent, /Chat opened/);
  });

  it("keeps settings edits through a lost connection and asks before replacing changed sources", async t => {
    let snapshot = enabled;
    t.mock.method(api, "today", async () => {
      if (!snapshot) throw new Error("offline");
      return snapshot;
    });
    await mount(t, enabled, TodaySettingsSection);
    await fill("#today-interval", "42");
    snapshot = undefined;
    await act(async () => window.dispatchEvent(new Event("focus")));
    assert.equal(select("#today-interval").value, "42");
    snapshot = { ...enabled, summary: { ...enabled.summary, revision: 4 }, settings: { ...enabled.settings, notes: false } };
    await click("Try again");
    assert.equal(select("#today-interval").value, "42");
    assert.ok(button("Save").disabled);
    await click("Reload");
    assert.equal(select("#today-interval").value, "120");
  });

  it("hides retries for uncertain actions and stale goal alerts", async t => {
    const goal = { id: "goal", objective: "Draft response", status: "needs-input", lastChatId: "current", steps: [] };
    const item = { id: "attention", goalId: "goal", kind: "attention", title: "Permission needed", status: "open", createdAt: 1, sources: [] };
    let snapshot = { ...enabled, items: [{ ...item, chatId: "current" }], goals: [{ ...goal, actionStatus: "uncertain" }] };
    t.mock.method(api, "today", async () => snapshot);
    const updateGoal = t.mock.method(api, "updateGoal", async () => snapshot);
    await mount(t, snapshot);
    assert.doesNotMatch(document.body.textContent, /Review in chat|Give direction/);
    assert.equal([...document.querySelectorAll('a[href="/chat/current"]')].filter(a => a.textContent === "Open in chat").length, 1, "uncertain goal keeps Open in chat as a read-only link");
    assert.equal([...document.querySelectorAll("button")].filter(b => b.textContent === "Open in chat").length, 0, "uncertain goal must not expose review button");
    await act(async () => select('button[aria-label="More goal actions"]').dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" })));
    assert.doesNotMatch(document.body.textContent, /Review in chat|Give direction/);
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    snapshot = { ...enabled, summary: { ...enabled.summary, revision: 3 }, items: [{ ...item, chatId: "older" }], goals: [goal] };
    await receive(snapshot.summary);
    assert.equal(document.body.textContent.match(/Review in chat/g)?.length ?? 0, 0, "stale attention item cannot start a review");
    const reviewBtns = [...document.querySelectorAll("button")].filter(b => b.textContent === "Open in chat");
    assert.equal(reviewBtns.length, 1, "valid needs-input goal exposes Open in chat button");
    await act(async () => reviewBtns[0].click());
    assert.deepEqual(updateGoal.mock.calls[0].arguments.slice(0, 3), ["goal", "review", 3]);
  });

  it("shows distinct same-day briefs with their own Gmail links, subjects, and activity", async t => {
    const when = new Date(2030, 0, 2, 10).getTime();
    const brief = (name, subject, rfc822MessageId, createdAt = when) => ({
      id: name, title: "Update " + name, detail: "Review " + name, kind: "brief", status: "open", createdAt,
      chatId: "run-" + name, sources: [{ id: "source-" + name, chatId: "run-" + name, label: "Gmail",
        gmail: { messageId: "msg_fixture_" + name, accountId: account.accountId, subject, rfc822MessageId } }],
    });
    const items = [
      brief("design", "Prototype review", "msg_design@example.test"),
      brief("travel", "Rail tickets #12 & #13", undefined, when - 60000),
      brief("earlier", "Earlier review", undefined, when - 86400000),
    ];
    t.mock.method(api, "today", async () => ({ ...enabled, items }));
    await mount(t, enabled);
    const visible = label => [...document.querySelectorAll("a")].filter(a => a.textContent === label && !a.closest("details:not([open])"));
    const direct = visible("Open in Gmail");
    assert.equal(direct.length, 2);
    for (const [i, link] of direct.entries()) {
      const message = items[i].sources[0].gmail;
      assert.ok(link.closest("li").textContent.includes(message.subject));
      const url = new URL(link.href);
      assert.equal(url.origin, "https://mail.google.com");
      assert.equal(url.searchParams.get("authuser"), "sender@example.test");
      assert.equal(url.hash, "#all/" + message.messageId);
      assert.equal(link.target, "_blank");
      assert.ok(link.relList.contains("noreferrer") && link.relList.contains("noopener"));
    }
    const itemMenus = [...document.querySelectorAll('button[aria-label="More item actions"]')].filter(b => !b.closest("details:not([open])"));
    assert.equal(itemMenus.length, 2);
    for (const trigger of itemMenus) {
      await act(async () => trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" })));
      assert.ok([...document.querySelectorAll('[role="menuitem"]')].some(el => el.textContent?.includes("View activity")));
      await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    }
    const queries = visible("Search Gmail").map(a => decodeURIComponent(new URL(a.href).hash));
    assert.deepEqual(queries, ["#search/rfc822msgid:msg_design@example.test", '#search/subject:"Rail tickets #12 & #13"']);
  });

  it("does not convert a legacy title or malformed source into an external URL", async t => {
    const sources = [
      { id: "legacy", chatId: "run", label: "Gmail" },
      { id: "invalid", chatId: "run", label: "Gmail", gmail: { messageId: "../compose?to=other", subject: "Private", accountId: "mail-primary" } },
      { id: "note", chatId: "run", label: "Notes" },
    ];
    const item = { id: "item", title: "Confidential", detail: "Reminder", kind: "brief", status: "open", createdAt: 1, chatId: "run", sources };
    t.mock.method(api, "today", async () => ({ ...enabled, items: [item] }));
    await mount(t, enabled);
    assert.equal(document.querySelector('a[target="_blank"]'), null);
    assert.ok(document.body.textContent.includes("Gmail · Notes"));
    await act(async () => select('button[aria-label="More item actions"]').dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" })));
    assert.ok([...document.querySelectorAll('[role="menuitem"]')].some(el => el.textContent?.includes("View activity")));
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  });

  it("does not substitute a sibling account or let an untrusted subject choose the link destination", async t => {
    const message = { messageId: "msg_fixture_unknown", accountId: "other", subject: 'Budget " /#compose <script>\ud800', rfc822MessageId: "invalid#url" };
    const item = { id: "brief", title: "Private title", kind: "brief", status: "open", createdAt: 1, chatId: "run",
      sources: [{ id: "mail", chatId: "run", label: "Gmail", gmail: message }] };
    t.mock.method(api, "today", async () => ({ ...enabled, items: [item] }));
    await mount(t, enabled);
    assert.equal(document.querySelector("script"), null);
    const links = [...document.querySelectorAll('a[target="_blank"]')];
    assert.equal(links.length, 2);
    for (const link of links) {
      assert.ok(link.href.startsWith("https://mail.google.com/mail/#"));
      assert.doesNotMatch(link.href, /authuser|invalid|Private|other/);
    }
    assert.ok(links[1].href.includes("#search/subject%3A"));
  });

  it("reads only the brief summary locally and stops playback before the voice conversation", async t => {
    const brief = {
      id: "brief", kind: "brief", status: "open", createdAt: 1, chatId: "source", sources: [],
      title: "Morning brief", detail: "You have a meeting today.", draft: "Private message body",
    };
    t.mock.method(api, "today", async () => ({ ...enabled, items: [brief] }));
    const queued = t.mock.method(SpeechPlayer.prototype, "enqueue", () => {});
    const stopped = t.mock.method(SpeechPlayer.prototype, "close", () => {});
    globalThis.AudioContext = class { async resume() {} async close() {} };
    t.after(() => { delete globalThis.AudioContext; });
    await mount(t, enabled);
    await click("Read aloud");
    assert.deepEqual(queued.mock.calls.map(c => c.arguments), [[brief.detail, "en"]]);
    assert.equal(queued.mock.calls[0].this.provider, "kokoro");
    await act(async () => useApp.setState({ voiceFor: "chat-voice" }));
    assert.equal(stopped.mock.callCount(), 1);
    assert.ok(button("Read aloud").disabled);
  });

  it("requires device opt-in and shows a single private notification per update", async t => {
    const alerts = [];
    window.isSecureContext = true;
    globalThis.Notification = class {
      static permission = "granted";
      constructor(title, options) { alerts.push({ title, ...options }); }
    };
    t.after(() => { delete globalThis.Notification; });
    const set = notificationId => act(async () => useApp.setState({ today: { ...enabled.summary, notificationId } }));
    await mount(t, enabled, Alerts);
    await set("private-first");
    assert.equal(alerts.length, 0);
    writeFlag(STORAGE_KEYS.todayAlerts, true);
    await set("private-second");
    await set("private-second");
    await set(undefined);
    await set("private-second");
    assert.equal(alerts.length, 1);
    assert.doesNotMatch(JSON.stringify(alerts[0]), /private-second/);
  });

  it("selects and deletes multiple completed goals and items, supports Shift-click and Escape, and prunes hidden selections on project change", async t => {
    const project = { id: "proj-a", name: "Project A", description: "", instructions: "", personality: null, createdAt: 1, updatedAt: 1, tint: "sage" };
    const goals = [
      { id: "g-done", objective: "Finished goal", status: "completed", projectId: null, steps: [], completedSteps: 0, progress: "Done", createdAt: 1, updatedAt: 10 },
      { id: "g-proj", objective: "Project goal", status: "cancelled", projectId: "proj-a", steps: [], completedSteps: 0, progress: "Cancelled", createdAt: 1, updatedAt: 20 },
    ];
    const items = [
      { id: "i-done", title: "Done item", detail: "All done", kind: "follow-up", status: "done", projectId: null, chatId: "run-1", sources: [], createdAt: 1, updatedAt: 30, read: true },
      { id: "i-comp", title: "Completed update", detail: "Finished task", kind: "completed", status: "open", projectId: null, chatId: "run-2", sources: [], createdAt: 1, updatedAt: 40, read: false },
    ];
    let snapshot = {
      ...enabled,
      settings: { ...enabled.settings, projectIds: ["proj-a"] },
      goals,
      items,
      summary: { ...enabled.summary, revision: 2 },
    };
    const toasts = [];
    t.mock.method(api, "today", async () => snapshot);
    const del = t.mock.method(api, "deleteCompletedToday", async (itemIds, goalIds) => {
      const iSet = new Set(itemIds);
      const gSet = new Set(goalIds);
      const deletedCount = snapshot.items.filter(i => iSet.has(i.id)).length + snapshot.goals.filter(g => gSet.has(g.id)).length;
      snapshot = {
        ...snapshot,
        items: snapshot.items.filter(i => !iSet.has(i.id)),
        goals: snapshot.goals.filter(g => !gSet.has(g.id)),
        summary: { ...snapshot.summary, revision: snapshot.summary.revision + 1 },
      };
      return { ...snapshot, deletedCount };
    });

    await mount(t, snapshot);
    await act(async () => useApp.setState({ projects: [project], toast: (msg, tone) => toasts.push({ msg, tone }) }));

    // Enter select mode, select all, clear, then Escape
    await click("Select");
    const checkboxes = () => [...document.querySelectorAll('[role="checkbox"]')];
    assert.equal(checkboxes().length, 4);
    await click("Select all");
    assert.match(document.body.textContent, /4 selected/);
    await click("Clear");
    assert.match(document.body.textContent, /0 selected/);
    await act(async () => {
      checkboxes()[0].dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    assert.equal(checkboxes().length, 0);

    // Shift-click range selection (first through third)
    await click("Select");
    await act(async () => checkboxes()[0].click());
    await act(async () => checkboxes()[2].dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true })));
    assert.match(document.body.textContent, /3 selected/);

    // Switch project filter to Project A -> only g-proj stays selected
    await fill('select[aria-label="Projects"]', "proj-a");
    assert.equal(checkboxes().length, 1);
    assert.match(document.body.textContent, /1 selected/);

    // Switch back to all projects and delete two items (g-done and i-done)
    await fill('select[aria-label="Projects"]', "");
    await click("Select all");
    await click("Clear");
    await act(async () => checkboxes()[0].click());
    await act(async () => checkboxes()[2].click());
    assert.match(document.body.textContent, /2 selected/);
    await click("Delete");
    const dialog = select('[role="dialog"]');
    assert.match(dialog.textContent, /Delete 2 completed items\?/);
    await act(async () => button("Delete 2 items").click());
    assert.deepEqual(del.mock.calls[0].arguments, [["i-done"], ["g-done"]]);
    assert.equal(snapshot.items.length, 1);
    assert.equal(snapshot.goals.length, 1);
    assert.ok(toasts.some(t => t.tone === "ok" && /Deleted 2 completed items/.test(t.msg)));

    // Single delete on remaining completed goal (goals appear before items)
    await click("Delete");
    assert.match(select('[role="dialog"]').textContent, /Delete 1 completed item\?/);
    await act(async () => button("Delete item").click());
    assert.deepEqual(del.mock.calls[1].arguments, [[], ["g-proj"]]);
    assert.equal(snapshot.goals.length, 0);
    assert.equal(snapshot.items.length, 1);
  });

  it("selects and deletes multiple earlier briefs, snoozed, and dismissed items with Shift-click, Escape, collapse exit, and project pruning", async t => {
    const project = { id: "proj-a", name: "Project A", description: "", instructions: "", personality: null, createdAt: 1, updatedAt: 1, tint: "sage" };
    const now = Date.now();
    const yesterday = now - 86_400_000;
    const items = [
      { id: "brief-today", title: "Today brief", detail: "Current", kind: "brief", status: "open", projectId: null, chatId: "run-0", sources: [], createdAt: now, updatedAt: now, read: false },
      { id: "brief-old", title: "Old brief", detail: "Previous day", kind: "brief", status: "open", projectId: null, chatId: "run-1", sources: [], createdAt: yesterday, updatedAt: yesterday, read: true },
      { id: "snoozed-proj", title: "Snoozed project item", detail: "Later", kind: "follow-up", status: "open", projectId: "proj-a", chatId: "run-2", sources: [], createdAt: now, updatedAt: now, read: true, snoozedUntil: now + 3_600_000 },
      { id: "dismissed-1", title: "Dismissed one", detail: "Skipped", kind: "decision", status: "dismissed", projectId: null, chatId: "run-3", sources: [], createdAt: now, updatedAt: now, read: true },
    ];
    let snapshot = {
      ...enabled,
      settings: { ...enabled.settings, projectIds: ["proj-a"] },
      items,
      summary: { ...enabled.summary, revision: 2 },
    };
    const toasts = [];
    t.mock.method(api, "today", async () => snapshot);
    const del = t.mock.method(api, "deleteEarlierToday", async (itemIds) => {
      const iSet = new Set(itemIds);
      const deletedCount = snapshot.items.filter(i => iSet.has(i.id)).length;
      snapshot = {
        ...snapshot,
        items: snapshot.items.filter(i => !iSet.has(i.id)),
        summary: { ...snapshot.summary, revision: snapshot.summary.revision + 1 },
      };
      return { ...snapshot, deletedCount };
    });

    await mount(t, snapshot);
    await act(async () => useApp.setState({ projects: [project], toast: (msg, tone) => toasts.push({ msg, tone }) }));

    const details = () => [...document.querySelectorAll("details")].find(d => d.querySelector("summary")?.textContent?.includes("Earlier briefs"));
    assert.ok(details() && !details().open, "Earlier section starts collapsed");
    await act(async () => {
      details().open = true;
      details().dispatchEvent(new Event("toggle"));
    });
    const inDetails = label => [...details().querySelectorAll("button")].find(b => b.textContent === label);
    const checkboxes = () => [...details().querySelectorAll('[role="checkbox"]')];

    // Enter select mode via aria-label, select all, clear, Escape
    await act(async () => details().querySelector('button[aria-label="Select earlier items"]').click());
    assert.equal(checkboxes().length, 3);
    await act(async () => inDetails("Select all").click());
    assert.match(details().textContent, /3 selected/);
    await act(async () => inDetails("Clear").click());
    assert.match(details().textContent, /0 selected/);
    await act(async () => checkboxes()[0].dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    assert.equal(checkboxes().length, 0);

    // Shift-click range selection, then collapse exits select mode
    await act(async () => details().querySelector('button[aria-label="Select earlier items"]').click());
    await act(async () => checkboxes()[0].click());
    await act(async () => checkboxes()[1].dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true })));
    assert.match(details().textContent, /2 selected/);
    await act(async () => {
      details().open = false;
      details().dispatchEvent(new Event("toggle"));
    });
    assert.equal(checkboxes().length, 0);

    // Reopen, select all, filter to Project A -> only snoozed-proj remains selected
    await act(async () => {
      details().open = true;
      details().dispatchEvent(new Event("toggle"));
    });
    await act(async () => details().querySelector('button[aria-label="Select earlier items"]').click());
    await act(async () => inDetails("Select all").click());
    assert.match(details().textContent, /3 selected/);
    await fill('select[aria-label="Projects"]', "proj-a");
    assert.equal(checkboxes().length, 1);
    assert.match(details().textContent, /1 selected/);

    // Reset filter and bulk delete two items (snoozed-proj and dismissed-1; deferred come before old briefs)
    await fill('select[aria-label="Projects"]', "");
    await act(async () => inDetails("Clear").click());
    await act(async () => checkboxes()[0].click());
    await act(async () => checkboxes()[1].click());
    assert.match(details().textContent, /2 selected/);
    await act(async () => inDetails("Delete").click());
    assert.match(select('[role="dialog"]').textContent, /Delete 2 earlier items\?/);
    await act(async () => button("Delete 2 items").click());
    assert.deepEqual(del.mock.calls[0].arguments, [["snoozed-proj", "dismissed-1"]]);
    assert.ok(toasts.some(t => t.tone === "ok" && /Deleted 2 earlier items/.test(t.msg)));

    // Single delete on remaining earlier brief
    await act(async () => inDetails("Delete").click());
    assert.match(select('[role="dialog"]').textContent, /Delete 1 earlier item\?/);
    await act(async () => button("Delete item").click());
    assert.deepEqual(del.mock.calls[1].arguments, [["brief-old"]]);
    assert.deepEqual(snapshot.items.map(i => i.id), ["brief-today"]);
  });

  it("selects and deletes finished activity runs while protecting running ones, showing linked card warnings", async t => {
    const project = { id: "proj-a", name: "Project A", description: "", instructions: "", personality: null, createdAt: 1, updatedAt: 1, tint: "sage" };
    const t1 = new Date(2030, 0, 2, 10, 0).getTime();
    const t2 = new Date(2030, 0, 2, 12, 0).getTime();
    const t3 = new Date(2030, 0, 2, 14, 0).getTime();
    const runs = [
      { id: "r-running", kind: "check", chatId: "c-run", projectId: null, startedAt: t3, status: "running" },
      { id: "r-done", kind: "check", chatId: "c-done", projectId: null, startedAt: t2, status: "done", tokens: 1200, cost: 0.01 },
      { id: "r-proj", kind: "brief", chatId: "c-proj", projectId: "proj-a", startedAt: t1, status: "error", error: "Timed out" },
    ];
    const items = [
      { id: "i-linked", title: "Linked item", detail: "From r-done", kind: "follow-up", status: "open", projectId: null, chatId: "c-done", sources: [], createdAt: t2, updatedAt: t2, read: false },
    ];
    let snapshot = {
      ...enabled,
      settings: { ...enabled.settings, projectIds: ["proj-a"] },
      runs,
      items,
      summary: { ...enabled.summary, revision: 2 },
    };
    const toasts = [];
    t.mock.method(api, "today", async () => snapshot);
    const del = t.mock.method(api, "deleteTodayRuns", async (runIds) => {
      const rSet = new Set(runIds);
      const deletedCount = snapshot.runs.filter(r => rSet.has(r.id)).length;
      const nextRuns = snapshot.runs.filter(r => !rSet.has(r.id));
      const survivingChats = new Set(nextRuns.map(r => r.chatId));
      const nextItems = snapshot.items.filter(i => survivingChats.has(i.chatId));
      const deletedItemCount = snapshot.items.length - nextItems.length;
      snapshot = {
        ...snapshot,
        runs: nextRuns,
        items: nextItems,
        summary: { ...snapshot.summary, revision: snapshot.summary.revision + 1 },
      };
      return { ...snapshot, deletedCount, deletedItemCount };
    });

    await mount(t, snapshot);
    await act(async () => useApp.setState({ projects: [project], toast: (msg, tone) => toasts.push({ msg, tone }) }));

    const details = () => [...document.querySelectorAll("details")].find(d => d.querySelector("summary")?.textContent?.includes("Activity and model usage"));
    assert.ok(details() && !details().open, "Activity section starts collapsed");
    await act(async () => {
      details().open = true;
      details().dispatchEvent(new Event("toggle"));
    });
    const inDetails = label => [...details().querySelectorAll("button")].find(b => b.textContent === label);
    const checkboxes = () => [...details().querySelectorAll('[role="checkbox"]')];

    // Running run has no delete button
    assert.equal(details().querySelectorAll('button[aria-label^="Delete "]').length, 2);

    // Select mode protects running run (only 2 checkboxes)
    await act(async () => details().querySelector('button[aria-label="Select activity entries"]').click());
    assert.equal(checkboxes().length, 2);
    await act(async () => inDetails("Select all").click());
    assert.match(details().textContent, /2 selected/);
    await act(async () => inDetails("Clear").click());
    assert.match(details().textContent, /0 selected/);
    await act(async () => checkboxes()[0].dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    assert.equal(checkboxes().length, 0);

    // Project filter prunes hidden selection
    await act(async () => details().querySelector('button[aria-label="Select activity entries"]').click());
    await act(async () => inDetails("Select all").click());
    assert.match(details().textContent, /2 selected/);
    await fill('select[aria-label="Projects"]', "proj-a");
    assert.equal(checkboxes().length, 1);
    assert.match(details().textContent, /1 selected/);

    // Reset filter, shift-click both finished runs, verify linked card warning + timestamp preview
    await fill('select[aria-label="Projects"]', "");
    await act(async () => inDetails("Clear").click());
    await act(async () => checkboxes()[0].click());
    await act(async () => checkboxes()[1].dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true })));
    assert.match(details().textContent, /2 selected/);
    await act(async () => inDetails("Delete").click());
    const dialog = select('[role="dialog"]');
    assert.match(dialog.textContent, /Delete 2 activity entries\?/);
    assert.match(dialog.textContent, /Source check · .*Jan 2/);
    assert.match(dialog.textContent, /Daily brief · Project A · .*Jan 2/);
    assert.match(dialog.textContent, /also removes 1 linked Today card/i);
    await act(async () => button("Delete 2 entries").click());
    assert.deepEqual(del.mock.calls[0].arguments, [["r-done", "r-proj"]]);
    assert.ok(toasts.some(t => t.tone === "ok" && /Deleted 2 activity entries/.test(t.msg)));
    assert.equal(snapshot.runs.length, 1);
    assert.equal(snapshot.items.length, 0);
  });

  it("supports single-item IconButton deletion on finished activity entries", async t => {
    const t1 = new Date(2030, 0, 2, 10, 0).getTime();
    let snapshot = {
      ...enabled,
      runs: [{ id: "r-single", kind: "check", chatId: "c-single", projectId: null, startedAt: t1, status: "done" }],
      items: [],
      summary: { ...enabled.summary, revision: 2 },
    };
    const toasts = [];
    t.mock.method(api, "today", async () => snapshot);
    const del = t.mock.method(api, "deleteTodayRuns", async (runIds) => {
      snapshot = { ...snapshot, runs: snapshot.runs.filter(r => !runIds.includes(r.id)), summary: { ...snapshot.summary, revision: 3 } };
      return { ...snapshot, deletedCount: 1, deletedItemCount: 0 };
    });

    await mount(t, snapshot);
    await act(async () => useApp.setState({ toast: (msg, tone) => toasts.push({ msg, tone }) }));
    const details = [...document.querySelectorAll("details")].find(d => d.querySelector("summary")?.textContent?.includes("Activity and model usage"));
    await act(async () => {
      details.open = true;
      details.dispatchEvent(new Event("toggle"));
    });
    const iconBtn = details.querySelector('button[aria-label^="Delete Source check"]');
    assert.ok(iconBtn);
    await act(async () => iconBtn.click());
    assert.match(select('[role="dialog"]').textContent, /Delete 1 activity entry\?/);
    await act(async () => button("Delete entry").click());
    assert.deepEqual(del.mock.calls[0].arguments, [["r-single"]]);
    assert.ok(toasts.some(t => t.tone === "ok" && /Deleted 1 activity entry/.test(t.msg)));
    assert.equal(snapshot.runs.length, 0);
  });

  it("declutters active goal cards with collapsed research log, two footer buttons, and overflow menu", async t => {
    const future = Date.now() + 86_400_000;
    const goal = {
      id: "goal-clean",
      objective: "Finalize apartment lease renewal",
      status: "working",
      projectId: null,
      deadline: future,
      steps: ["Read Info/Apartment.md", "Draft reply to landlord"],
      completedSteps: 1,
      nextStep: "Wait for landlord fee breakdown",
      progress: "Checked calendar and email.\nNext step: Wait for landlord fee breakdown\nRaw lookup log line.",
      lastChatId: "run-goal",
      createdAt: 1,
      updatedAt: 2,
    };
    const snapshot = { ...enabled, goals: [goal], summary: { ...enabled.summary, revision: 2 } };
    t.mock.method(api, "today", async () => snapshot);
    const updateGoal = t.mock.method(api, "updateGoal", async () => snapshot);

    await mount(t, snapshot);
    assert.ok(document.body.textContent.includes("Finalize apartment lease renewal"));
    assert.ok(document.body.textContent.includes("In progress"));
    assert.ok(document.body.textContent.includes("Next step:"));
    assert.ok(document.body.textContent.includes("Wait for landlord fee breakdown"));

    const logDetails = [...document.querySelectorAll("details")].find(d => d.querySelector("summary")?.textContent?.includes("Research log"));
    assert.ok(logDetails && !logDetails.open, "Research log starts collapsed");
    assert.match(logDetails.textContent, /Raw lookup log line/);
    assert.match(logDetails.textContent, /Draft reply to landlord/);

    // Only Open in chat, Mark done, and ··· menu button should live in the card footer.
    const card = logDetails.closest(".today-row");
    assert.ok(card);
    const footerLink = card.querySelector('a[href="/chat/run-goal"]');
    assert.equal(footerLink?.textContent, "Open in chat");
    assert.ok(button("Mark done"));
    assert.ok(card.querySelector('button[aria-label="More goal actions"]'));
    assert.doesNotMatch(card.textContent, /Review in chat|Give direction|Cancel goal/);

    // Mark done sends complete
    await click("Mark done");
    assert.deepEqual(updateGoal.mock.calls[0].arguments.slice(0, 3), ["goal-clean", "complete", 2]);

    // Overflow menu exposes Pause, Give direction, and Cancel goal
    await act(async () => card.querySelector('button[aria-label="More goal actions"]').dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" })));
    const pauseItem = [...document.querySelectorAll('[role="menuitem"]')].find(el => el.textContent?.includes("Pause"));
    assert.ok(pauseItem, "Pause must be in ··· menu");
    await act(async () => pauseItem.click());
    assert.deepEqual(updateGoal.mock.calls[1].arguments.slice(0, 3), ["goal-clean", "pause", 2]);
  });

  it("renders clickable note chips that open the quick side drawer and subtle Save to memory? chips", async t => {
    const notePath = "Info/Apartment.md";
    const suggestion = {
      id: "memsug_note_1",
      text: "Prefers email communication with the building manager.",
      scope: "personal",
      kind: "preference",
      origin: "inferred",
      fromExternalContext: true,
      sourceChatId: "run-note",
      sourceLabel: "Today · Info/Apartment.md",
      sourceNotePath: notePath,
      createdAt: 1,
    };
    const item = {
      id: "item-note",
      title: "Lease renewal reminder",
      detail: "Renewal notice is due next month.",
      kind: "follow-up",
      status: "open",
      projectId: null,
      chatId: "run-note",
      createdAt: 1,
      updatedAt: 1,
      read: false,
      sources: [
        { id: "src-note", chatId: "run-note", label: "Notes", note: { path: notePath } },
        { id: "src-bad", chatId: "run-note", label: "Notes", note: { path: "../secret.md" } },
      ],
    };
    const snapshot = { ...enabled, items: [item], summary: { ...enabled.summary, revision: 2 } };
    t.mock.method(api, "today", async () => snapshot);
    const readNote = t.mock.method(api, "readNote", async (p) => ({
      path: p,
      name: "Apartment",
      content: "# Apartment\n\nLease renews June 1.",
      updatedAt: 10,
    }));
    const acceptSug = t.mock.method(api, "acceptMemorySuggestion", async () => ({
      id: "mem_saved_1",
      text: suggestion.text,
      scope: "personal",
      kind: "preference",
      origin: "inferred",
      sourceLabel: suggestion.sourceLabel,
      createdAt: 2,
      updatedAt: 2,
    }));

    const toasts = [];
    const previous = useApp.getState();
    const root = createRoot(select("#root"));
    useApp.setState({
      today: snapshot.summary,
      connections: [gmail],
      memorySuggestions: [suggestion],
      noteDrawerPath: null,
      toast: (msg, tone) => toasts.push({ msg, tone }),
      settings: { ...previous.settings, locale: "en", scheduledConnectors: { gmail: true, composio: true, notes: true } },
    });
    t.after(async () => {
      await act(async () => root.unmount());
      useApp.setState(previous);
      localStorage.clear();
    });

    await act(async () => root.render(el(Tooltip.Provider, null,
      el(MemoryRouter, { initialEntries: ["/today"] },
        el("div", null,
          el(Routes, null, el(Route, { path: "/today", element: el(TodayPage) })),
          el(NoteSideDrawer),
        ),
      ),
    )));

    // Only valid note chip renders
    const chip = [...document.querySelectorAll("button")].find(b => b.textContent === notePath);
    assert.ok(chip, "valid note path chip should render");
    assert.equal([...document.querySelectorAll("button")].find(b => b.textContent === "../secret.md"), undefined);

    // Click note chip -> opens quick side drawer without leaving /today
    await act(async () => chip.click());
    assert.equal(useApp.getState().noteDrawerPath, notePath);
    assert.equal(readNote.mock.calls[0].arguments[0], notePath);
    assert.match(document.body.textContent, /Lease renews June 1\./);
    assert.ok(document.querySelector(`a[href="/notes?path=${encodeURIComponent(notePath)}"]`));

    // Subtle Save to memory? chip expands and saves on click
    const memChip = button("Save to memory?");
    assert.equal(memChip.getAttribute("aria-expanded"), "false");
    await act(async () => memChip.click());
    assert.equal(memChip.getAttribute("aria-expanded"), "true");
    assert.match(document.body.textContent, /Prefers email communication with the building manager\./);
    await click("Save");
    assert.equal(acceptSug.mock.calls[0].arguments[0], suggestion.id);
    assert.equal(useApp.getState().memorySuggestions.length, 0);
    assert.ok(useApp.getState().memories.some(m => m.id === "mem_saved_1"));
    assert.ok(toasts.some(t => t.tone === "ok"));
  });

  it("declutters Needs you and Coming up item cards with two visible buttons and an overflow menu", async t => {
    const decision = {
      id: "item-decision",
      kind: "decision",
      title: "Renew trial?",
      detail: "Auto-charge scheduled next week.",
      status: "open",
      read: false,
      chatId: "run-decision",
      createdAt: 1,
      updatedAt: 1,
      sources: [],
    };
    const meeting = {
      id: "item-meeting",
      kind: "meeting",
      title: "Sync conflict",
      detail: "Two events overlap.",
      status: "open",
      read: false,
      dueAt: Date.now() + 7_200_000,
      chatId: "run-meeting",
      createdAt: 1,
      updatedAt: 1,
      sources: [],
    };
    const snapshot = { ...enabled, items: [decision, meeting], summary: { ...enabled.summary, revision: 2 } };
    t.mock.method(api, "today", async () => snapshot);
    const updateItem = t.mock.method(api, "updateTodayItem", async () => snapshot);

    await mount(t, snapshot);

    const cards = [...document.querySelectorAll(".today-row")];
    assert.equal(cards.length, 2);
    for (const card of cards) {
      const btnLabels = [...card.querySelectorAll("button")].map(b => b.textContent || b.getAttribute("aria-label"));
      assert.deepEqual(btnLabels, ["Discuss", "Mark done", "More item actions"]);
      assert.doesNotMatch(card.textContent, /Mark as read|Snooze 1 h|Dismiss|View activity/);
    }

    // Primary button Mark done sends done
    await act(async () => cards[0].querySelectorAll("button")[1].click());
    assert.deepEqual(updateItem.mock.calls[0].arguments.slice(0, 3), ["item-decision", "done", 2]);

    // Overflow menu exposes Mark as read, Snooze 1 h, View activity, Dismiss
    await act(async () => cards[1].querySelector('button[aria-label="More item actions"]').dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" })));
    const menuItems = [...document.querySelectorAll('[role="menuitem"]')].map(el => el.textContent?.trim());
    assert.ok(menuItems.some(l => l === "Mark as read"));
    assert.ok(menuItems.some(l => l === "Snooze 1 h"));
    assert.ok(menuItems.some(l => l === "View activity"));
    assert.ok(menuItems.some(l => l === "Dismiss"));
    await act(async () => [...document.querySelectorAll('[role="menuitem"]')].find(el => el.textContent?.trim() === "Mark as read").click());
    assert.deepEqual(updateItem.mock.calls[1].arguments.slice(0, 3), ["item-meeting", "read", 2]);
  });
});

it("the Today lifecycle model matches every rendered card and its primary controls", async t => {
  const { todayCases } = await import("../formal/today-cards.ts");
  const { SUPPORTED_LOCALES } = await import("../shared/brand.ts");
  const { translate } = await import("../src/locales/index.ts");
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const rows = [...todayCases(now)];
  const snapshot = { ...enabled, items: rows.map(row => row.item) };
  t.mock.method(api, "today", async () => snapshot);
  await mount(t, snapshot);
  for (const { code } of SUPPORTED_LOCALES) {
    await act(async () => useApp.setState(s => ({ settings: { ...s.settings, locale: code } })));
    const cards = [...document.querySelectorAll("h3")].filter(h => h.closest("[data-today-item]"));
    const index = new Map(cards.map(h => [h.textContent, h.closest("[data-today-item]")]));
    assert.equal(cards.length, rows.length);
    for (const { item, done, restore, listen } of rows) {
      const card = index.get(item.id);
      assert.ok(card, item.id);
      for (const [key, expected] of [["today.markDone", done], ["today.restore", restore], ["today.listen", listen]]) {
        const controls = [...card.querySelectorAll("button")].filter(b => b.textContent === translate(code, key));
        const trace = code + " " + item.id + " " + key;
        assert.equal(controls.length, Number(expected), trace);
        for (const control of controls) {
          assert.equal(control.disabled, false, trace);
          assert.equal(control.closest('[role="menu"],[hidden],[aria-hidden="true"]'), null, trace);
          assert.equal(card.contains(control.closest("details")), false, trace);
        }
      }
    }
  }
  t.diagnostic(rows.length + " item states across " + SUPPORTED_LOCALES.length + " locales");
});

it("each Today completion control sends exactly its own command and revision", async t => {
  const { todayCases } = await import("../formal/today-cards.ts");
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const steps = [...todayCases(now)].filter(row => row.done || row.restore);
  // After each dispatch, supply the next independent case instead of a
  // simulated outcome. The route checker verifies the actual outcomes.
  let cursor = 0;
  const snapshot = () => ({ ...enabled, summary: { ...enabled.summary, revision: cursor + 1 },
    items: cursor < steps.length ? [steps[cursor].item] : [] });
  t.mock.method(api, "today", async () => snapshot());
  const update = t.mock.method(api, "updateTodayItem", async () => {
    cursor++;
    return snapshot();
  });
  await mount(t, snapshot());
  for (const [index, { item, done }] of steps.entries()) {
    const card = document.querySelector("[data-today-item]");
    assert.equal(card?.querySelector("h3")?.textContent, item.id);
    const control = [...card.querySelectorAll("button")].find(b => b.textContent === (done ? "Mark done" : "Restore"));
    assert.ok(control, item.id);
    await act(async () => control.click());
    assert.equal(update.mock.callCount(), index + 1, item.id);
    assert.deepEqual(update.mock.calls[index].arguments, [item.id, done ? "done" : "restore", index + 1, undefined], item.id);
  }
  t.diagnostic(steps.length + " verified button clicks");
});

it("daily brief completion stops speech, preserves the draft and only moves that card", async t => {
  const items = ["first", "second"].map(id => ({
    id, title: id, detail: "Fixture summary", draft: "Review first", kind: "brief", status: "open",
    chatId: "fixture", projectId: null, read: false, sources: [], createdAt: 1, updatedAt: 1,
  }));
  let snapshot = { ...enabled, items };
  t.mock.method(api, "today", async () => snapshot);
  const calls = [];
  t.mock.method(api, "updateTodayItem", async (id, command, revision) => {
    calls.push([id, command, revision]);
    snapshot = { ...snapshot, summary: { ...snapshot.summary, revision: revision + 1 },
      items: snapshot.items.map(item => item.id !== id ? item : { ...item, status: command === "done" ? "done" : "open" }) };
    return snapshot;
  });
  t.mock.method(SpeechPlayer.prototype, "enqueue", () => {});
  const stopped = t.mock.method(SpeechPlayer.prototype, "close", () => {});
  globalThis.AudioContext = class { async resume() {} async close() {} };
  t.after(() => { delete globalThis.AudioContext; });
  await mount(t, snapshot);
  const brief = id => [...document.querySelectorAll('[data-today-item="brief"]')]
    .find(card => card.querySelector("h3").textContent === id);
  const action = (id, label) => [...brief(id).querySelectorAll("button")].find(b => b.textContent === label);
  await act(async () => action("second", "Read aloud").click());
  assert.ok(action("second", "Stop"));
  await act(async () => action("second", "Mark done").click());
  assert.equal(stopped.mock.callCount(), 1);
  assert.ok(action("first", "Mark done"));
  assert.equal(action("second", "Mark done"), undefined);
  assert.match(action("second", "Restore").closest("section").querySelector("h2").textContent, /Completed/);
  await act(async () => action("second", "Restore").click());
  assert.ok(action("second", "Mark done"));
  assert.ok(action("second", "Read aloud"));
  assert.match(brief("second").querySelector("details").textContent, /Review first/);
  assert.deepEqual(calls, [["second", "done", 2], ["second", "restore", 3]]);
});
