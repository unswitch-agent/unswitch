// Settings → Experimental → Next-click hints: recording is a choice of its own, and the results compare both ways of guessing.
import assert from "node:assert/strict";
import { before, it } from "node:test";
import { act } from "react";
import { $, open, until } from "./helpers/app-ui.mjs";

before(() => Promise.all([import("../src/features/settings/SettingsPage.tsx"), import("../plugins/next-clicks/client.tsx")]));

const plugin = { id: "next-clicks", name: "Next-click hints", description: "Numbers controls.", kind: "plugin", source: "built-in", category: "Desktop", categoryId: "plugins", version: "0.1.0", publisher: "unswitch", requires: [], state: "ready", experimental: true, hasSettings: true };
const none = { clicks: 0, first: 0, top5: 0 };
const off = { supported: true, record: false, hints: false, permitted: true, model: { stage: "missing", progress: 0, mb: 1596 },
  stats: { recorded: 0, byHint: 0, notListed: 0, count: none, blend: none, countOnSame: none, scanMs: null, rankMs: null } };
const text = () => document.body.textContent, toggle = name => $(`[role="switch"][aria-label="${name}"]`);

it("starts off, asks the server to record, and then shows how good the guesses are", async t => {
  const sent = [], real = globalThis.fetch;
  let status = off;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (!String(url).includes("/plugins/next-clicks/")) return real(url, init);
    if (init?.method === "POST") {
      sent.push([String(url).split("/").at(-1), JSON.parse(init.body)]);
      status = { ...off, record: true, permitted: false, stats: { recorded: 12, byHint: 1, notListed: 1, count: { clicks: 10, first: 3, top5: 6 }, blend: { clicks: 4, first: 3, top5: 4 }, countOnSame: { clicks: 4, first: 1, top5: 2 }, scanMs: 60, rankMs: 80 } };
    }
    return Response.json(status);
  });
  await open(t, { path: "/settings?section=experimental", settings: { experimental: true }, plugins: [plugin] });
  await until(() => toggle("Record my clicks"), "the panel is open");
  assert.equal(toggle("Record my clicks").getAttribute("aria-checked"), "false");
  assert.equal(toggle("Number the likely next clicks").disabled, true);
  assert.match(text(), /Downloads 1\.6 GB/);
  assert.match(text(), /No clicks recorded yet/);
  await act(async () => toggle("Record my clicks").click());
  await until(() => /Clicks recorded: 12/.test(text()), "the results are shown");
  assert.deepEqual(sent, [["settings", { record: true }]]);
  assert.match(text(), /macOS permissions are missing/);
  assert.match(text(), /Click count25%50%Click count and Beveridge75%100%/);
  assert.match(text(), /60 ms to read the screen, 80 ms to guess/);
});
