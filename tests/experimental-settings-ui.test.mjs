// Settings → Experimental: the switch, the experiments below it, and that they aren't also under Skills & Plugins.
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { act } from "react";
import { $, api, app, db, open, until } from "./helpers/app-ui.mjs";

before(() => Promise.all([import("../src/features/settings/SettingsPage.tsx"), import("../src/features/skills/SkillsPage.tsx")]));

const lab = { id: "lab", name: "Lab idea", description: "Tries something.", kind: "plugin", source: "built-in", category: "Lab", categoryId: "plugins", version: "0.0.1", publisher: "unswitch", requires: [], state: "available", experimental: true };
const text = () => document.body.textContent, toggle = name => $(`[role="switch"][aria-label="${name}"]`);
const flip = name => act(async () => toggle(name).click());
const page = { path: "/settings?section=experimental" };

describe("Settings → Experimental", () => {
  it("is off, says when there is nothing to try, and is saved by the server", async t => {
    await open(t, page);
    await until(() => toggle("Show experiments"), "the page is open");
    assert.equal(toggle("Show experiments").getAttribute("aria-checked"), "false");
    assert.doesNotMatch(text(), /no experiments in this version/);
    await flip("Show experiments");
    await until(() => /no experiments in this version/.test(text()), "it is on");
    assert.equal(db.user().settings.experimental, true);
  });

  it("lists experiments with a switch each, and says which one could not stop", async t => {
    await open(t, { ...page, settings: { experimental: true }, plugins: [lab, { ...lab, id: "other", name: "Ordinary", experimental: undefined }] });
    await until(() => toggle("Lab idea"), "the experiment is listed");
    assert.equal(toggle("Ordinary"), null);
    const added = t.mock.method(api, "installPlugin", async () => ({ ...lab, state: "ready" }));
    await flip("Lab idea");
    assert.deepEqual(added.mock.calls[0].arguments, ["lab"]);
    assert.equal(toggle("Lab idea").getAttribute("aria-checked"), "true");

    t.mock.method(globalThis, "fetch", async () => Response.json({ settings: { ...app.getState().settings, experimental: false }, failed: ["Lab idea"] }));
    await flip("Show experiments");
    assert.equal(toggle("Lab idea"), null);
    assert.match(app.getState().toasts.at(-1).text, /Lab idea did not stop cleanly/);
  });

  it("keeps experiments out of Skills & Plugins", async t => {
    await open(t, { path: "/skills", settings: { experimental: true }, plugins: [lab, { ...lab, id: "other", name: "Ordinary", experimental: undefined }] });
    await until(() => /Ordinary/.test(text()), "the page is open");
    assert.doesNotMatch(text(), /Lab idea/);
  });
});
