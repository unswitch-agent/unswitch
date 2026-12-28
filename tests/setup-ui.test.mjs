// First-time setup inside the real app: the question about what opens first. Settings and progress are saved by the real routes.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act } from "react";
import { $, app, db, named, open, press, until, window } from "./helpers/app-ui.mjs";

/** Opens setup at a step, on both sides. */
async function openSetup(t, step, settings) {
  const setup = { completed: false, modelReady: true, step };
  await open(t, { path: "/setup", setup, settings });
  Object.assign(db.user().setup, setup);
  await until(() => $("h1"), "setup is open");
}
const title = () => $("h1").textContent;
const choices = () => [...document.querySelectorAll('[role="radio"]')];
const nameOf = radio => document.getElementById(radio.getAttribute("aria-labelledby")).textContent;
const chosen = () => choices().filter(radio => radio.getAttribute("aria-checked") === "true").map(nameOf);
const choose = name => act(async () => choices().find(radio => nameOf(radio) === name).click());
const saved = () => { const { start, tilesTurn } = db.user().settings; return { start, tilesTurn }; };
const untouched = { start: undefined, tilesTurn: undefined };

describe("what opens first", () => {
  it("comes after the style, with today's Start chosen, and says where to change it", async t => {
    await openSetup(t, "personality");
    await press("Continue");
    assert.equal(db.user().setup.step, "start", "the server knows the step");
    assert.equal(title(), "What should open first?");
    assert.match($("main").textContent, /change this at any time under Settings → Appearance/);
    assert.deepEqual(choices().map(nameOf), ["Start with tiles", "A new chat"]);
    assert.deepEqual(chosen(), ["Start with tiles"]);
    await press("Back");
    assert.equal(db.user().setup.step, "personality");
  });

  it("saves each choice in the two settings that Appearance shows", async t => {
    await openSetup(t, "start");
    await choose("A new chat");
    assert.deepEqual(saved(), { start: false, tilesTurn: false });
    assert.deepEqual(chosen(), ["A new chat"]);
    await choose("Start with tiles");
    assert.deepEqual(saved(), { start: true, tilesTurn: true });
    await choose("A new chat");
    await press("Continue");
    assert.equal(db.user().setup.step, "memory");
    assert.deepEqual(saved(), { start: false, tilesTurn: false });
  });

  for (const button of ["Skip", "Continue", "Skip setup"]) it(`changes nothing when the person only presses ${button}`, async t => {
    await openSetup(t, "start");
    await press(button);
    await until(() => db.user().setup.step === (button === "Skip setup" ? "done" : "memory"), "setup goes on");
    assert.deepEqual(saved(), untouched);
  });

  it("can be read out and answered with the keyboard", async t => {
    await openSetup(t, "start");
    assert.equal($('[role="radiogroup"]').getAttribute("aria-label"), title());
    for (const radio of choices()) {
      assert.ok(document.getElementById(radio.getAttribute("aria-describedby")).textContent);
      assert.equal(radio.querySelector(".first-picture").getAttribute("aria-hidden"), "true");
    }
    const [tiles, chat] = choices();
    await act(async () => { tiles.focus(); tiles.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })); });
    await until(() => document.activeElement === chat && chosen()[0] === "A new chat", "the arrow key picks the other one");
    assert.deepEqual(saved(), { start: false, tilesTurn: false });
  });
});

describe("someone who already uses Unswitch", () => {
  it("is not sent back to setup, and Start opens as before", async t => {
    await open(t, { setup: { completed: true, modelReady: true, step: "done" } });
    await until(() => $(".start"), "Start is open");
    assert.ok(!choices().length);
    assert.deepEqual(saved(), untouched);
  });

  it("goes on where an earlier version stopped", async t => {
    await openSetup(t, "memory");
    assert.equal(title(), "Should I remember things between chats?");
  });

  for (const [what, settings, name] of [
    ["Start off", { start: false }, "A new chat"],
    ["only Live tiles off", { start: true, tilesTurn: false }, "Start with tiles"],
  ]) it(`keeps ${what} when they replay setup`, async t => {
    await openSetup(t, "start", settings);
    assert.deepEqual(chosen(), [name]);
    await press("Continue");
    assert.deepEqual(saved(), { ...untouched, ...settings });
    assert.ok(!app.getState().toasts.length && named("Back"));
  });
});
