// The theme colors: every text stays readable in each of them, in light and dark, and the choice is kept.
import "./setup-env.mjs";
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { it } from "node:test";
import { runInNewContext } from "node:vm";
import { Hono } from "hono";
import { START_THEMES, startThemeOf, THEME_COLORS, themeChoiceFor, type ThemeColor, themeColorOf } from "../shared/types.ts";
import { ENCRYPTED_KEYS, keepLook, STORAGE_KEYS } from "../src/lib/storage.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

type Tokens = Record<string, string>;
type Rgb = [number, number, number];

const read = (file: string) => readFileSync(new URL(`../src/design/${file}`, import.meta.url), "utf8");
const [base, colors, ground] = ["tokens.css", "colors.css", "ground.css"].map(read);

/** What the rule with exactly this selector sets. */
function tokens(css: string, selector: string): Tokens {
  const start = css.indexOf(`\n${selector} {`);
  assert.ok(start >= 0, `no rule for ${selector}`);
  const body = css.slice(css.indexOf("{", start) + 1, css.indexOf("}", start));
  return Object.fromEntries([...body.matchAll(/--([\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [name, value]));
}

const others = THEME_COLORS.filter(color => color !== "blue");
const light = (color: ThemeColor) => tokens(colors, `:is(:root, .swatch)[data-color="${color}"]`);
// The page, a swatch in Settings, and a part of the page that is always dark, such as a notice.
const dark = (color: ThemeColor) => tokens(colors, `:is(:root[data-theme="dark"], [data-theme="dark"] .swatch)[data-color="${color}"],\n[data-color="${color}"] [data-theme="dark"]`);

/** The tokens in the order in which the browser applies them. A color's light block also matches in the dark. */
const look = (color: ThemeColor, theme: "light" | "dark"): Tokens => ({
  ...tokens(base, ":root"),
  ...(theme === "dark" ? tokens(base, '[data-theme="dark"]') : {}),
  ...(color === "blue" ? {} : light(color)),
  ...(color !== "blue" && theme === "dark" ? dark(color) : {}),
});

const each = <T>(values: T, change: (value: number) => number) => (values as number[]).map(change) as T;
function linear(hex: string): Rgb {
  assert.match(hex, /^#[0-9a-f]{6}$/);
  return each([1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16) / 255) as Rgb, c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
}
const luminance = ([r, g, b]: Rgb) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
const contrast = (a: Rgb, b: Rgb) => (Math.max(luminance(a), luminance(b)) + 0.05) / (Math.min(luminance(a), luminance(b)) + 0.05);
function oklab([r, g, b]: Rgb): Rgb {
  const [l, m, s] = each([0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b, 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b, 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b] as Rgb, Math.cbrt);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}
function fromOklab([L, a, b]: Rgb): Rgb {
  const [l, m, s] = each([L + 0.3963377774 * a + 0.2158037573 * b, L - 0.1055613458 * a - 0.0638541728 * b, L - 0.0894841775 * a - 1.291485548 * b] as Rgb, c => c ** 3);
  return each([4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s] as Rgb, c => Math.min(1, Math.max(0, c)));
}
/** The quieter text on a tile: color-mix(in oklab, <text> 84%, <fill>). */
const softened = (text: Rgb, fill: Rgb) => fromOklab(oklab(text).map((c, i) => c * 0.84 + oklab(fill)[i] * 0.16) as Rgb);
/** A color as the browser works it out from the tokens. */
function solve(value: string, now: Tokens): Rgb {
  const name = /^var\(--([\w-]+)\)$/.exec(value)?.[1];
  if (name) return solve(now[name], now);
  const mix = /^color-mix\(in oklab, (.+) (\d+)%, (.+)\)$/.exec(value);
  if (!mix) return linear(value.replace(/^#(\w)(\w)(\w)$/, "#$1$1$2$2$3$3"));
  const share = Number(mix[2]) / 100, second = oklab(solve(mix[3], now));
  return fromOklab(oklab(solve(mix[1], now)).map((c, i) => c * share + second[i] * (1 - share)) as Rgb);
}
const distance = (a: string, b: string) => Math.hypot(...oklab(linear(a)).map((c, i) => c - oklab(linear(b))[i]));

const PAGES = ["bg", "surface", "raised", "sunken"];
const TEXT: [text: string[], on: string[]][] = [
  [["ink", "ink-2", "ink-3", "accent", "ok", "warn", "bad"], PAGES],
  [["ink", "ink-2", "ink-3", "accent"], ["accent-soft"]],
  [["accent-ink"], ["accent"]],
];
/** Fills of tiles, with the color of the text on them. */
const TILES = [["tile-accent", "#ffffff"], ["tile-deep", "#ffffff"], ["tile-tint", "ink"], ["surface", "ink"]];

for (const color of THEME_COLORS) for (const theme of ["light", "dark"] as const) {
  it(`keeps every text readable in ${color}, ${theme}`, () => {
    const now = look(color, theme);
    const value = (name: string) => linear(name.startsWith("#") ? name : now[name]);
    const poor: string[] = [];
    const check = (what: string, text: Rgb, fill: Rgb) => {
      const ratio = contrast(text, fill);
      if (ratio < 4.5) poor.push(`${what}: ${ratio.toFixed(2)}`);
    };
    for (const [texts, fills] of TEXT) for (const text of texts) for (const fill of fills) check(`${text} on ${fill}`, value(text), value(fill));
    for (const [fill, text] of TILES) {
      check(`text on ${fill}`, value(text), value(fill));
      check(`softer text on ${fill}`, softened(value(text), value(fill)), value(fill));
    }
    assert.deepEqual(poor, []);
  });
}

for (const color of THEME_COLORS) for (const theme of ["light", "dark"] as const) {
  it(`keeps words straight on the ground readable in ${color}, ${theme}`, () => {
    // In light, too, the ground is dark, so words on it have colors of their own.
    const now = { ...look(color, theme), ...(theme === "light" ? tokens(ground, '[data-ground="deep"]:not([data-theme="dark"]) .canvas') : {}) };
    const poor = [...["ink", "ink-2", "ink-3", "accent", "ok", "warn", "bad"].flatMap(text => ["ground", "ground-2"].map(fill => [text, fill])), ["accent-ink", "accent"]].flatMap(([text, fill]) => {
      const ratio = contrast(solve(now[text], now), solve(now[fill], now));
      return ratio < 4.5 ? [`${text} on ${fill}: ${ratio.toFixed(2)}`] : [];
    });
    assert.deepEqual(poor, []);
  });
}

it("gives every sheet the class that its words take their colors from", () => {
  const root = new URL("../", import.meta.url);
  const wrong = (files: string, classes: RegExp) => globSync(files, { cwd: root }).flatMap(file =>
    [...readFileSync(new URL(file.replaceAll("\\", "/"), root), "utf8").matchAll(classes)].map(([found]) => `${file}: ${found}`));
  // ground.css knows a sheet by its plain class. One that is only a sheet while open keeps the light words of the ground on its white face: use FoldOut.
  assert.deepEqual(wrong("{src,plugins}/**/*.tsx", /(?<![\w-])(?:group-)?(?:open|data-\[state=open\]):bg-(?:surface|bg|sunken|raised|[a-z]+-soft)\b[^\s"'`]*/g), []);
  // Setup has these straight on the ground, which would show through a sheet that isn't solid.
  assert.deepEqual(wrong("src/features/{setup,models}/*.tsx", /(?<![\w-])(?:hover:)?bg-(?:surface|bg|sunken|raised|[a-z]+-soft)\/\d+/g), []);
});

it("changes the same tokens in every color, and all of them again in the dark", () => {
  const known = { ...tokens(base, ":root"), ...tokens(base, '[data-theme="dark"]') };
  const names = Object.keys(light("teal")).sort();
  const darkNames = Object.keys(dark("teal")).sort();
  assert.deepEqual(names.filter(name => !darkNames.includes(name)), [], "the light block would show through in the dark");
  assert.deepEqual(darkNames.filter(name => !(name in known)), []);
  for (const name of ["bg", "ink", "accent", "tile-accent", "tile-deep", "tile-tint", "ground", "ground-2", "shadow-color", "scrim"]) assert.ok(names.includes(name), name);
  for (const color of others) {
    assert.deepEqual(Object.keys(light(color)).sort(), names, color);
    assert.deepEqual(Object.keys(dark(color)).sort(), darkNames, color);
  }
  assert.deepEqual(new Set([...colors.matchAll(/data-color="(\w+)"/g)].map(([, color]) => color)), new Set(THEME_COLORS));
  assert.equal(tokens(colors, '.swatch[data-color="blue"]')["tile-accent"], look("blue", "light")["tile-accent"]);
});

it("offers colors that nobody mixes up with each other or with the red for attention", () => {
  for (const theme of ["light", "dark"] as const) {
    const fills = [...THEME_COLORS.map(color => [color, look(color, theme)["tile-accent"]]), ["attention", look("blue", theme)["tile-hot"]]];
    for (const [i, [name, fill]] of fills.entries()) for (const [other, next] of fills.slice(i + 1)) {
      assert.ok(distance(fill, next) > 0.07, `${name} and ${other} look alike (${distance(fill, next).toFixed(3)})`);
    }
  }
});

it("shows the chosen look before the first paint", t => {
  const kept = new Map<string, string>();
  const localStorage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value); } };
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: localStorage });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
  const script = readFileSync(new URL("../public/theme.js", import.meta.url), "utf8");
  const start = () => {
    const dataset: Tokens = {};
    runInNewContext(script, { localStorage, matchMedia: () => ({ matches: false }), document: { documentElement: { dataset }, querySelector: () => null } });
    return { ...dataset };
  };
  assert.deepEqual(start(), { theme: "light", color: "blue", text: "default", ground: "deep" });
  keepLook({ theme: "dark", color: "teal", text: "large", ground: "wall" });
  assert.deepEqual(start(), { theme: "dark", color: "teal", text: "large", ground: "wall" });
  // Encrypted browser data opens only after the first paint, so the look can't move there.
  for (const key of [STORAGE_KEYS.theme, STORAGE_KEYS.color, STORAGE_KEYS.text, STORAGE_KEYS.ground]) assert.ok(!ENCRYPTED_KEYS.includes(key), key);
  assert.ok(ENCRYPTED_KEYS.includes(STORAGE_KEYS.voice));
});

it("saves the color, ignores one it doesn't know, and is blue without one", async t => {
  const broker = startTestBroker();
  t.after(() => broker.close());
  const { user } = await import("../server/store/db.ts");
  const app = new Hono().route("/api", (await import("../server/routes/settings.ts")).settingsRoutes);
  const patch = async (body: unknown) => {
    const response = await app.request("/api/settings", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.equal(response.status, 200);
    return (await response.json() as { themeColor?: string }).themeColor;
  };
  assert.equal(user().settings.themeColor, undefined, "a profile from before there were colors");
  assert.equal(await patch({ theme: "dark" }), undefined);
  for (const color of THEME_COLORS) assert.equal(await patch({ themeColor: color }), color);
  for (const themeColor of ["red", "", null, 7, "toString"]) assert.equal(await patch({ themeColor }), "graphite");
  assert.equal(await patch({ textSize: "large" }), "graphite");
  for (const value of [undefined, null, "red", 7]) assert.equal(themeColorOf(value), "blue");
});

it("saves the Start theme, ignores one it doesn't know, and is flat without one", async t => {
  const broker = startTestBroker();
  t.after(() => broker.close());
  const { user } = await import("../server/store/db.ts");
  const app = new Hono().route("/api", (await import("../server/routes/settings.ts")).settingsRoutes);
  const patch = async (body: unknown) => {
    const response = await app.request("/api/settings", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.equal(response.status, 200);
    return (await response.json() as { startTheme?: string }).startTheme;
  };
  assert.equal(user().settings.startTheme, undefined, "a profile from before there were themes");
  for (const startTheme of START_THEMES) assert.equal(await patch({ startTheme }), startTheme);
  for (const startTheme of ["glass", "", null, 7, "toString"]) assert.equal(await patch({ startTheme }), "after-dark");
  for (const value of [undefined, null, "glass", 7]) assert.equal(startThemeOf(value), "flat");
  assert.deepEqual(START_THEMES.map(theme => themeChoiceFor(theme, "system")), ["system", "system", "light", "dark"]);
});
