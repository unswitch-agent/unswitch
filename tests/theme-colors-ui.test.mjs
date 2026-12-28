// The theme color in Settings > Appearance, used by mouse, keyboard and screen reader, and what it does to the page.
import assert from "node:assert/strict";
import { it } from "node:test";
import { act } from "react";
import { THEME_COLORS } from "../shared/types.ts";
import { bg } from "../src/locales/bg.ts";
import { en } from "../src/locales/en.ts";
import { ptBR } from "../src/locales/pt-BR.ts";
import { keepLook, STORAGE_KEYS } from "../src/lib/storage.ts";
import { $, app, db, open, until, wait, window } from "./helpers/app-ui.mjs";

const page = () => document.documentElement.dataset;
const kept = () => ["theme", "color", "text"].map(name => window.localStorage.getItem(STORAGE_KEYS[name]));
const group = words => $(`[role=radiogroup][aria-label="${words["settings.appearance.color"]}"]`);
const radios = words => [...group(words).querySelectorAll("[role=radio]")];

/** The chosen color, after checking that it is told by a check mark and by its name. */
function chosen(words) {
  const on = radios(words).filter(radio => radio.getAttribute("aria-checked") === "true");
  assert.equal(on.length, 1);
  assert.deepEqual(radios(words).filter(radio => radio.querySelector("svg")), on);
  assert.equal(group(words).nextElementSibling.textContent, on[0].getAttribute("aria-label"));
  return on[0].dataset.color;
}
async function openAppearance(t, words, settings) {
  await open(t, { path: "/settings?section=appearance", settings });
  await until(() => group(words), "Appearance is open");
}

for (const [locale, words] of [["en", en], ["pt-BR", ptBR], ["bg", bg]]) it(`names every color, and is blue without a choice, in ${locale}`, async t => {
  await openAppearance(t, words, { locale });
  assert.deepEqual(radios(words).map(radio => [radio.dataset.color, radio.getAttribute("aria-label")]), THEME_COLORS.map(color => [color, words[`settings.appearance.color.${color}`]]));
  assert.deepEqual([chosen(words), page().color], ["blue", "blue"]);
});

it("applies a color at once, by press or arrow key, and keeps it for the next start", async t => {
  await openAppearance(t, en, { theme: "dark" });
  const radio = color => radios(en).find(node => node.dataset.color === color);
  await act(async () => radio("plum").click());
  assert.deepEqual([chosen(en), page().color, page().theme], ["plum", "plum", "dark"]);
  await act(async () => {
    radio("plum").focus();
    radio("plum").dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    await wait(20);
  });
  assert.equal(document.activeElement, radio("violet"));
  assert.deepEqual([chosen(en), page().color], ["violet", "violet"]);
  await until(() => db.user().settings.themeColor === "violet", "the color is saved");
  assert.deepEqual(kept(), ["dark", "violet", "default"]);
});

it("shows blue for a color from another version", async t => {
  await openAppearance(t, en, { themeColor: "chartreuse" });
  assert.deepEqual([chosen(en), page().color], ["blue", "blue"]);
});

it("keeps the last look while the settings are on their way", async t => {
  await act(async () => keepLook({ theme: "dark", color: "teal", text: "large", ground: "wall" }));
  Object.assign(page(), { theme: "dark", color: "teal", text: "large", ground: "wall" });
  await open(t, { status: "offline", runtime: null });
  assert.deepEqual([page().theme, page().color, page().text, page().ground], ["dark", "teal", "large", "wall"]);
  assert.deepEqual(kept(), ["dark", "teal", "large"]);
  await act(async () => app.setState({ status: "ready", runtime: { version: "test" }, settings: { ...app.getState().settings, themeColor: "rose" } }));
  assert.deepEqual([page().theme, page().color, page().text, page().ground], ["light", "rose", "default", "deep"]);
});

it("gives the browser's own bar the color of the page", async t => {
  const meta = Object.assign(document.createElement("meta"), { name: "theme-color", content: "#ffffff" });
  document.head.append(meta);
  document.documentElement.style.setProperty("--ground", "#005a57");
  t.after(() => { meta.remove(); document.documentElement.removeAttribute("style"); });
  await openAppearance(t, en, { themeColor: "teal" });
  assert.equal(meta.content, "#005a57");
});

it("offers the Start themes by picture and name, and lets Daylight and After dark decide between light and dark", async t => {
  await openAppearance(t, en, { theme: "light" });
  const themes = () => [...$(`[role=radiogroup][aria-label="${en["settings.appearance.look"]}"]`).querySelectorAll("[role=radio]")];
  const dark = () => [...document.querySelectorAll("button")].find(node => node.textContent === en["settings.appearance.themeDark"]);
  const on = () => themes().findIndex(radio => radio.getAttribute("aria-checked") === "true");
  assert.deepEqual(themes().map(radio => radio.textContent), ["Flat", "Flat 3D", "Daylight", "After dark"]);
  assert.equal(on(), 0);
  assert.ok(!dark().disabled);
  await act(async () => themes()[3].click());
  await until(() => db.user().settings.startTheme === "after-dark", "the theme is saved");
  assert.deepEqual([on(), page().theme, dark().disabled], [3, "dark", true]);
  assert.equal(db.user().settings.theme, "light", "the choice between light and dark is kept for later");
  await act(async () => themes()[0].click());
  await until(() => db.user().settings.startTheme === "flat", "it is flat again");
  assert.deepEqual([page().theme, dark().disabled], ["light", false]);
});
