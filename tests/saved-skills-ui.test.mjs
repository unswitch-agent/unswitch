// Making a skill from a chat and starting it from the message box, in the real app. What a skill may say and what a model gets is in saved-skills.test.ts.
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { act } from "react";
import { $, api, app, applyServerEvent, chat, named, now, open, press, until, wait, window } from "./helpers/app-ui.mjs";

before(() => Promise.all([import("../src/features/skills/SkillReview.tsx"), import("../src/features/skills/SkillMenu.tsx"), import("../src/features/skills/SkillsPage.tsx"), import("../src/features/chat/ChatPage.tsx")]));

const all = (query, root = document) => [...root.querySelectorAll(query)];
const skill = (name, more = {}) => ({ id: `skl_${[...name].reduce((sum, letter) => sum * 31n + BigInt(letter.codePointAt(0)), 7n).toString(16).slice(-16).padStart(16, "0")}`, version: 1, name, text: `What “${name}” does.`, state: "on", createdAt: now, updatedAt: now, ...more });
const box = () => $("#composer-input"), dialog = () => $('[role="dialog"]:has(#skill-name)'), options = () => all('[role="option"]').map(node => node.querySelector("span span").textContent);
const chip = () => $(".composer-about")?.textContent;
const type = (field, value) => act(async () => {
  Object.getOwnPropertyDescriptor(field.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype, "value").set.call(field, value);
  field.dispatchEvent(new window.Event("input", { bubbles: true }));
});
const key = (name, at = document.activeElement) => act(async () => { at.dispatchEvent(new window.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })); });

const said = [{ id: "m1", chatId: "c1", role: "user", createdAt: now, status: "done", text: "Save this invoice in my note." }, { id: "m2", chatId: "c1", role: "assistant", createdAt: now, status: "done", parts: [{ type: "text", id: "p1", text: "Done." }] }];
const DRAFT = { name: "Save an invoice", text: "Add the sender and the amount to the note “Invoices”.", generated: true };

async function start(t, { draft = async () => DRAFT, save, ...state } = {}) {
  const sent = [], drafts = t.mock.method(api, "draftSkill", draft);
  const saved = t.mock.method(api, "saveSkill", save ?? (async ({ name, text, chatId, id, version = 0 }) => ({ skill: skill(name, { text, version: version + 1, ...(chatId ? { chatId } : {}), ...(id ? { id } : {}) }) })));
  t.mock.method(api, "earlierSkills", async () => ({ earlier: [{ name: "Old name", text: "The old text.", version: 1, savedAt: now }] }));
  const send = async (chatId, text, given) => { sent.push({ chatId, text, skill: given?.skill }); return chatId ?? "c1"; };
  // The server has the same messages as the window.
  const loadChat = async () => true;
  await open(t, { path: "/chat/c1", loadChat, chats: [{ ...chat, id: "c1", title: "Invoice", waiting: null }], messages: { c1: said }, savedSkills: [], skillReview: null, drafts: {}, send, ...state });
  await until(() => box() || $("#main h1"), "the page is there");
  return { sent, drafts, saved };
}

describe("saving a chat as a skill", () => {
  it("writes a draft to look over, and keeps what the person approved", async t => {
    let ready;
    const { drafts, saved } = await start(t, { draft: () => new Promise(resolve => { ready = () => resolve(DRAFT); }) });
    await press("Save as skill");
    await until(() => $('[role="dialog"]'), "the review is open");
    assert.match($('[role="dialog"]').textContent, /Nothing is saved yet.*Writing the skill/);
    assert.equal(named("Approve").disabled, true);
    await act(async () => ready());
    assert.deepEqual([$("#skill-name").value, $("#skill-text").value], [DRAFT.name, DRAFT.text]);
    assert.ok(named("Approve").matches("[data-hands]"), "voice can't approve it");
    await type($("#skill-text"), "Only the amount.");
    await press("Approve");
    assert.deepEqual(saved.mock.calls[0].arguments[0], { name: DRAFT.name, text: "Only the amount.", chatId: "c1" });
    assert.equal(dialog(), null);
    await press("Saved as Save an invoice");
    assert.equal($("#skill-text").value, "Only the amount.");
    assert.equal(drafts.mock.callCount(), 1, "from then on it leads to the skill");
  });

  it("names what can't stay in it, and offers to take it out", async t => {
    const problem = { code: "secret", without: "Log in and read." };
    const { saved } = await start(t, { draft: async () => ({ ...DRAFT, text: "Log in with password: hunter2 and read.", problem }) });
    await press("Save as skill");
    await until(dialog, "the draft is there");
    assert.match(dialog().textContent, /A skill can’t keep one/);
    assert.equal(named("Approve").disabled, true);
    await press("Remove it");
    assert.equal($("#skill-text").value, problem.without);
    await press("Approve");
    assert.equal(saved.mock.callCount(), 1);
  });

  it("a name that is taken replaces the other skill only when the person says so", async t => {
    const other = skill("Save an Invoice", { version: 4 }), { saved } = await start(t, { savedSkills: [other] });
    await press("Save as skill");
    await until(dialog, "the draft is there");
    assert.equal(named("Approve").disabled, true);
    await press("Replace it");
    await press("Approve");
    assert.deepEqual(saved.mock.calls[0].arguments[0], { name: DRAFT.name, text: DRAFT.text, chatId: "c1", id: other.id, version: 4 });
  });

  it("a draft that fails can be tried again, and a refusal leaves the text in place", async t => {
    let fails = true;
    await start(t, { draft: async () => { if (fails) throw new Error("No connection"); return DRAFT; }, save: async () => { throw new Error("Not saved"); } });
    await press("Save as skill");
    await until(() => named("Try again"), "it says that it failed");
    assert.match($('[role="dialog"]').textContent, /No connection/);
    fails = false;
    await press("Try again");
    await until(dialog, "the draft is there");
    await press("Approve");
    assert.match(dialog().textContent, /Not saved/);
    assert.equal($("#skill-text").value, DRAFT.text);
  });

  it("asked for in words, it opens by itself only where it was asked and nothing else is open", async t => {
    const asked = [...said.slice(0, 1), { ...said[1], parts: [{ type: "activity", id: "a1", tool: "skill_save", label: "Opened the skill review", status: "done", skillReview: true }, ...said[1].parts] }];
    await start(t, { messages: { c1: asked } });
    const review = () => act(async () => { applyServerEvent({ type: "skill.review", chatId: "c1" }, app.setState, app.getState); });
    await review();
    assert.equal(app.getState().skillReview, null, "another window asked");
    assert.equal(named("Save as skill"), undefined, "one button is enough");
    await press("Review the skill");
    await until(dialog, "the review is open");
    await press("Cancel");
    const { askedHere } = await import("../src/lib/dock-link.ts");
    askedHere.add("c1");
    t.after(() => askedHere.delete("c1"));
    await review();
    await until(dialog, "the review is open");
  });
});

describe("starting a skill from the message box", () => {
  const mine = [skill("Prepare a meeting"), skill("Answer a customer"), skill("Turned off", { state: "off" }), skill("From a file", { state: "review" })];

  it("the button lists them, and one can be sent without another word", async t => {
    const { sent } = await start(t, { savedSkills: mine });
    await press("Skills", $("[data-composer]"));
    await until(() => options().length, "the list is open");
    assert.deepEqual(options().sort(), ["Answer a customer", "Prepare a meeting"]);
    assert.ok(named("1 skill waits for your review"));
    await act(async () => { all('[role="option"]').find(node => node.textContent.includes("Prepare")).click(); });
    assert.match(chip(), /Prepare a meeting/);
    assert.equal(options().length, 0);
    await press("Send message");
    assert.deepEqual(sent, [{ chatId: "c1", text: "", skill: { id: mine[0].id, version: 1 } }]);
    assert.equal(chip(), undefined);
  });

  it("a slash finds one by its name, and Escape makes it an ordinary text", async t => {
    const { sent } = await start(t, { savedSkills: mine });
    await act(async () => box().focus());
    await type(box(), "/me");
    await until(() => options().length === 2, "the list is open");
    assert.equal(options()[0], "Prepare a meeting", "a word that begins like that comes first");
    await key("ArrowDown", box());
    assert.match($('[aria-selected="true"]').textContent, /Answer a customer/);
    await key("ArrowUp", box());
    await key("Enter", box());
    assert.match(chip(), /Prepare a meeting/);
    assert.equal(box().value, "");
    await type(box(), "The one with Ana");
    await press("Don’t use Prepare a meeting");
    assert.equal(box().value, "The one with Ana");
    await type(box(), "/me");
    await until(() => options().length, "the list is open again");
    await key("Escape", box());
    await type(box(), "/mee");
    await act(async () => wait(20));
    assert.equal(options().length, 0, "it stays closed until the slash is gone");
    await key("Enter", box());
    assert.deepEqual(sent, [{ chatId: "c1", text: "/mee", skill: undefined }]);
    await type(box(), "/usr/bin is a folder");
    await act(async () => wait(20));
    assert.equal(options().length, 0);
  });

  it("a message that was not sent gives the skill back, and one turned off meanwhile leaves the box", async t => {
    await start(t, { savedSkills: mine, send: async () => null });
    await type(box(), "/prep");
    await until(() => options().length, "the list is open");
    await key("Enter", box());
    await type(box(), "Tomorrow");
    await press("Send message");
    assert.match(chip(), /Prepare a meeting/);
    assert.equal(box().value, "Tomorrow");
    await act(async () => { applyServerEvent({ type: "saved-skills", savedSkills: [{ ...mine[0], state: "off" }] }, app.setState, app.getState); });
    assert.equal(chip(), undefined);
  });

  it("without any skill it says how to make one", async t => {
    await start(t);
    await press("Skills", $("[data-composer]"));
    await until(() => /No skills yet/.test(document.body.textContent), "it says so");
  });
});

describe("the menu for files, in Settings", () => {
  const computer = { path: "/settings?section=computer", savedSkills: [skill("Prepare a meeting")] };
  const names = system => $(`[role="switch"][aria-label="Skills in ${system}"]`);

  for (const [system, name] of [["windows", "File Explorer"], ["linux", "the file manager"]]) it(`takes the skills out with one switch on ${system}, where the names are kept`, async t => {
    t.mock.method(api, "finderMenu", async () => ({ menu: null }));
    const patched = t.mock.method(api, "patchSettings", async patch => ({ ...app.getState().settings, ...patch }));
    await start(t, computer);
    await until(() => /Start Unswitch when you log in/.test(document.body.textContent), "the page is there");
    assert.equal(names(name), null, "nothing without such a menu");
    await act(async () => app.setState({ runtime: { version: "test", fileMenus: system } }));
    assert.equal(names(name).getAttribute("aria-checked"), "true");
    assert.doesNotMatch(document.body.textContent, /Finder/);
    await act(async () => names(name).click());
    assert.deepEqual(patched.mock.calls[0].arguments[0], { skillsInFileMenus: false });
    assert.equal(names(name).getAttribute("aria-checked"), "false");
  });

  it("is turned on in System Settings on a Mac", async t => {
    let menu = "off";
    t.mock.method(api, "finderMenu", async () => ({ menu }));
    const opened = t.mock.method(api, "openFinderMenu", async () => ({ opened: true }));
    await start(t, computer);
    await until(() => /Unswitch menu in Finder/.test(document.body.textContent), "the row is there");
    assert.match(document.body.textContent, /System Settings, switch on Unswitch under File Providers/);
    await press("Turn on");
    menu = "on";
    await act(async () => { window.dispatchEvent(new window.Event("focus")); });
    await until(() => !named("Turn on"), "back from there, it is on");
    assert.match(document.body.textContent, /look under Services in the same menu/);
    await press("Change");
    assert.equal(opened.mock.callCount(), 2, "it is turned off in the same place");
  });

  it("is not among the skills", async t => {
    const asked = t.mock.method(api, "finderMenu", async () => ({ menu: "off" }));
    await start(t, { path: "/skills", savedSkills: [skill("Prepare a meeting")], runtime: { version: "test", fileMenus: "windows" } });
    await until(() => named("Edit Prepare a meeting"), "the page is there");
    assert.equal(asked.mock.callCount(), 0);
    assert.doesNotMatch(document.querySelector("#main").textContent, /Finder|File Explorer/);
  });
});

describe("your skills", () => {
  it("are changed, turned off and deleted on the Skills page, and what they said before is a press away", async t => {
    const mine = [skill("Prepare a meeting", { version: 2, changed: true }), skill("From a file", { state: "review" })];
    const { saved } = await start(t, { path: "/skills", savedSkills: mine });
    await until(() => named("Review From a file"), "the page is there");
    await press("Edit Prepare a meeting");
    await until(() => named("Use this text"), "the earlier text is there");
    await press("Use this text");
    assert.deepEqual([$("#skill-name").value, $("#skill-text").value], ["Old name", "The old text."]);
    await press("Save");
    assert.deepEqual(saved.mock.calls[0].arguments[0], { name: "Old name", text: "The old text.", id: mine[0].id, version: 2 });
    await press("Review From a file");
    await until(dialog, "the review is open");
    assert.ok(named("Approve"));
    await press("Cancel");
  });
});
