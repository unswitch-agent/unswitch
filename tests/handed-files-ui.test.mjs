// What a window does with files and folders that were sent from the file manager, in the real app. Who may send them and what is refused is in handed-files.test.ts.
import assert from "node:assert/strict";
import { before, beforeEach, describe, it } from "node:test";
import { act } from "react";
import { MAX_ATTACHMENTS } from "../shared/connector-files.ts";
import { $, api, app, named, now, open, press, until, wait, window } from "./helpers/app-ui.mjs";
import { takeHandedIdFromHash, takeLaunchKeyFromHash } from "../src/lib/browserSession.ts";

before(() => Promise.all([import("../src/features/files/HandedFiles.tsx"), import("../src/features/skills/SkillMenu.tsx"), import("../src/features/chat/ChatPage.tsx")]));
beforeEach(() => window.localStorage.clear());

const ID = "f".repeat(32);
const SKILL = { id: "skl_00000000000000a1", version: 3, name: "File an invoice", text: "Save it.", state: "on", createdAt: now, updatedAt: now };
const chips = () => [...document.querySelectorAll('[aria-label="Attached files"] li')].map(node => node.textContent);
const box = () => document.querySelector("textarea");
const dialog = () => $('[role="dialog"]');

/** Each ID works once, so every arrival has its own. */
let arrivals = 0;
async function arrive(t, handed, state = {}) {
  const id = (++arrivals).toString(16).padStart(32, "0");
  const sent = [], asked = [], shared = [];
  const files = (handed.files ?? []).map((given, index) => typeof given === "string" ? { index, name: given, bytes: given.length } : { index, name: "", bytes: 0, ...given });
  t.mock.method(api, "takeHanded", async id => { asked.push(id); return { folders: [], left: [], ...handed, files }; });
  t.mock.method(api, "handedFile", state.handedFile ?? (async (_id, index) => new window.Blob([files[index].name])));
  t.mock.method(api, "addFolder", state.addFolder ?? (async (path, mode) => { shared.push([path, mode]); return []; }));
  const send = async (chatId, text, given) => { sent.push({ chatId, text, files: given?.attachments?.map(({ name }) => name), skill: given?.skill }); return "c1"; };
  await open(t, { path: "/", savedSkills: [SKILL], drafts: {}, send, loadChat: async () => true, handedId: id, ...state.app });
  await until(() => asked.length, "the window asks for them");
  return { sent, asked, shared, id };
}

describe("files from the file manager", () => {
  it("takes the ID out of the address, together with a pairing key", () => {
    const at = hash => window.history.replaceState(null, "", `/${hash}`);
    at(`#f=${ID}`);
    assert.equal(takeHandedIdFromHash(), ID);
    assert.equal(window.location.hash, "");
    at(`#k=${"a".repeat(64)}&f=${ID}`);
    assert.equal(takeHandedIdFromHash(), ID);
    assert.equal(takeLaunchKeyFromHash(), "a".repeat(64), "the key is still there for the pairing");
    assert.equal(window.location.hash, "");
    for (const other of ["", "#f=short", `#f=${ID}0`, "#section"]) { at(other); assert.equal(takeHandedIdFromHash(), null); }
  });

  it("puts five files and a folder in a new message and sends nothing", async t => {
    const names = ["a.txt", "b.pdf", "c.png", "d.csv", "e.docx"];
    const { sent, asked, shared, id } = await arrive(t, { files: names, folders: [{ name: "Project", path: "/home/alice/Project", shared: false }] }, { app: { drafts: { new: "Look at these" } } });
    await until(() => chips().length, "the files are in the message");
    assert.equal(chips().length, 5);
    names.forEach((name, at) => assert.ok(chips()[at].includes(name)));
    assert.equal(box().value, "Look at these\nFolder: /home/alice/Project");
    assert.deepEqual(shared, [["/home/alice/Project", "read"]], "only for reading");
    assert.deepEqual([sent, asked, app.getState().handedId, app.getState().handedOver], [[], [id], null, null]);
  });

  it("starts the chosen skill with them right away", async t => {
    const { sent, shared } = await arrive(t, { files: ["invoice.pdf"], folders: [{ name: "Bills", path: "/home/alice/Bills", shared: true }], skill: SKILL.id });
    await until(() => sent.length, "the chat starts");
    assert.deepEqual(sent, [{ chatId: null, text: "Folder: /home/alice/Bills", files: ["invoice.pdf"], skill: { id: SKILL.id, version: 3 } }]);
    assert.deepEqual(shared, [], "a folder that is shared already keeps the access it has");
  });

  it("names selected text and a part of the screen, and writes links into the message", async t => {
    const { sent } = await arrive(t, { files: [{ from: "selection" }, { from: "screen" }], links: ["https://example.com/rates", "javascript:alert(1)"] });
    await until(() => chips().length, "both are in the message");
    assert.ok(chips()[0].includes("Selected text.txt") && chips()[1].includes("Part of the screen.png"), chips().join());
    assert.deepEqual([box().value, sent], ["https://example.com/rates", []]);
  });

  it("says that long text was cut before it goes on", async t => {
    await arrive(t, { files: [{ from: "selection" }], cut: true });
    await until(dialog, "it says so first");
    assert.match(dialog().textContent, /Selected text.*Only the first part/);
    await act(async () => named("Go on without them", dialog()).click());
    await until(() => chips().length, "the first part is in the message");
  });

  it("starts a skill without anything when it was picked alone", async t => {
    const { sent } = await arrive(t, { skill: SKILL.id });
    await until(() => sent.length, "the chat starts");
    assert.deepEqual(sent, [{ chatId: null, text: "", files: [], skill: { id: SKILL.id, version: 3 } }]);
  });

  it("lists the skills for the files, and starts the one that is picked", async t => {
    const { sent } = await arrive(t, { files: ["invoice.pdf"], choose: true });
    await until(() => document.querySelectorAll('[role="option"]').length, "the skills are listed");
    assert.deepEqual([chips().length, sent.length], [1, 0], "nothing starts before someone picks");
    await act(async () => document.querySelector('[role="option"]').click());
    await until(() => sent.length, "the chat starts");
    assert.deepEqual(sent, [{ chatId: null, text: "", files: ["invoice.pdf"], skill: { id: SKILL.id, version: 3 } }]);
  });

  it("keeps the files when the skill is gone or the chat can't start", async t => {
    const { sent } = await arrive(t, { files: ["invoice.pdf"], skill: "skl_00000000000000ff" });
    await until(() => chips().length, "the file waits in the message");
    assert.equal(sent.length, 0);
    await until(() => document.querySelectorAll('[role="option"]').length, "another skill can be picked");
    assert.match(document.body.textContent, /turned off or deleted/);
  });

  it("keeps them as well when nothing could be sent", async t => {
    await arrive(t, { files: ["invoice.pdf"], skill: SKILL.id }, { app: { send: async () => null } });
    await until(() => chips().length, "the file waits in the message");
  });

  it("names what was left out before anything starts", async t => {
    const { sent } = await arrive(t, { files: ["invoice.pdf", "broken.pdf"], folders: [{ name: "Private", path: "/home/alice/Private", shared: false }], left: [{ name: "id_rsa", why: "private" }], more: 3, skill: SKILL.id }, {
      handedFile: async (_id, index) => { if (index) throw new Error("gone"); return new window.Blob(["invoice.pdf"]); },
      addFolder: async () => { throw new Error("declined"); },
    });
    await until(() => dialog()?.textContent.includes("left out"), "it says so");
    for (const words of ["id_rsa", "Keys and private folders", "broken.pdf", "could not be read", "Private", "was not shared", "And 3 more"]) assert.ok(dialog().textContent.includes(words), words);
    assert.equal(sent.length, 0);
    await press("Start without them");
    await until(() => sent.length, "the skill starts");
    assert.deepEqual(sent[0].files, ["invoice.pdf"]);
  });

  it("says why a file takes long, and goes on without it when asked", async t => {
    const later = globalThis.setTimeout, stopped = [];
    t.mock.method(globalThis, "setTimeout", (run, ms, ...rest) => later(run, ms === 4_000 ? 10 : ms, ...rest));
    const { sent } = await arrive(t, { files: ["here.txt", "online.xlsx"], skill: SKILL.id }, {
      handedFile: (_id, index, signal) => index
        ? new Promise((_resolve, reject) => signal.addEventListener("abort", () => { stopped.push(index); reject(new Error("aborted")); }))
        : Promise.resolve(new window.Blob(["here.txt"])),
    });
    await until(() => named("Leave it out"), "it offers to go on");
    for (const words of ["1 of 2", "online.xlsx", "cloud folder has to download it first"]) assert.ok(dialog().textContent.includes(words), words);
    assert.ok(!dialog().textContent.includes("here.txt"), "only the file that is waited for");
    await press("Leave it out");
    await until(() => dialog()?.textContent.includes("left out"), "it names the file");
    assert.deepEqual([stopped, sent.length], [[1], 0]);
    assert.match(dialog().textContent, /online\.xlsx.*did not arrive in time/);
    await press("Start without them");
    await until(() => sent.length, "the skill starts");
    assert.deepEqual(sent[0].files, ["here.txt"]);
  });

  it("does nothing after Cancel, and says when nothing at all is left", async t => {
    const { sent } = await arrive(t, { left: [{ name: "id_rsa", why: "private" }] });
    await until(() => dialog()?.textContent.includes("Nothing could be sent"), "it says so");
    assert.equal(named("Go on without them"), undefined);
    await press("Close");
    await act(async () => wait(20));
    assert.deepEqual([sent, app.getState().handedId, chips()], [[], null, []]);
  });

  it("takes as many as a chat holds and names the others", async t => {
    await arrive(t, { files: Array.from({ length: MAX_ATTACHMENTS }, (_, at) => `file ${at}.txt`) });
    await until(() => chips().length === MAX_ATTACHMENTS, "all of them are attached");
    const input = document.querySelector('input[type="file"]');
    Object.defineProperty(input, "files", { value: [new window.File(["x"], "one more.txt")], configurable: true });
    await act(async () => input.dispatchEvent(new window.Event("change", { bubbles: true })));
    await until(() => document.body.textContent.includes("one more.txt"), "it says what is left out");
    assert.equal(chips().length, MAX_ATTACHMENTS);
    assert.match(document.body.textContent, /A message takes 64 files\. Left out: one more\.txt/);
  });
});
