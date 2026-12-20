import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { createElement as el } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RadioGroup } from "radix-ui";
import { defaultSettings, seedConnections } from "../server/store/seed.ts";
import { en } from "../src/locales/en.ts";

const css = readFileSync("src/design/tokens.css", "utf8");

test("UI utilities use the scalable type ramp and registered semantic colors", () => {
  // Existing UI sizes at a 16px root. Documents and user-authored content set their own styles.
  const sizes = new Set([9, 10, 11, 12, 13, 14, 15, 16, 17, 21, 28, 30, 32, 34, 36, 38]);
  const errors = [];
  for (const root of ["src", "plugins"]) {
    for (const file of readdirSync(root, { recursive: true }).filter(f => f.endsWith(".tsx"))) {
      const path = join(root, file);
      const source = readFileSync(path, "utf8");
      for (const [token, value, unit] of source.matchAll(/\btext-\[([\d.]+)([a-z%]+)\]/g)) {
        if (unit !== "rem" || !sizes.has(Number(value) * 16)) errors.push(path + " uses " + token);
      }
      // The UI uses the app face or monospace. Document renderers can preserve source fonts.
      for (const [token] of source.matchAll(/\bfont-(?:serif\b|\[[^\]]+\])/g)) errors.push(path + " uses " + token);
      for (const [token, color] of source.matchAll(/\b(?:bg|text|border)-(muted|surface-2|danger)\b/g)) {
        if (!css.includes("--color-" + color + ":")) errors.push(path + " uses unregistered " + token);
      }
    }
  }
  assert.deepEqual(errors, []);
  assert.match(css, /--control-size:\s*0\.9375rem;/);
  assert.match(css, /--hint-size:\s*0\.8125rem;/);
});

test("control density, state and hint presence never change the typography role", async () => {
  const { Choices, RadioCard, SectionTitle, SettingRow } = await import("../src/design/ui.tsx");
  const nodes = [
    el(SectionTitle, { hint: "Section hint" }, "Section title"),
    el(SettingRow, { title: "Setting label", description: "Setting hint" }),
    el(RadioGroup.Root, {}, el(RadioCard, { value: "one", title: "Card label", description: "Card hint" })),
    ...[true, false].flatMap(compact => [true, false].map(disabled => el(Choices, {
      label: "Group", value: "a", disabled, compact, onChange() {},
      options: [{ value: "a", label: "Selected label" }, { value: "b", label: "Other label", hint: "Option hint" }],
    }))),
  ];
  const doc = JSDOM.fragment(nodes.map(node => renderToStaticMarkup(node)).join(""));
  const roles = { title: "ui-heading", label: "ui-label", hint: "ui-hint" };
  const peers = [...doc.querySelectorAll("span, p, h2")].filter(n => !n.children.length && n.textContent);
  assert.equal(peers.length, 18);
  for (const peer of peers) {
    const role = roles[peer.textContent.split(" ").at(-1)];
    assert.ok(peer.classList.contains(role), peer.outerHTML);
    assert.doesNotMatch(peer.className, /\b(?:font-|leading-|text-\[|text-(?:xs|sm|base|lg|\d*xl)\b)/);
    assert.equal(peer.getAttribute("style"), null);
  }
});

if (process.env.UNSWITCH_TEST_CHROME === "1") {
  test("IMAP Reads and Changes keep the same computed type and left edge on desktop and phones", { timeout: 90_000 }, async t => {
    const { chromium } = await import("playwright-core");
    const { build } = await import("vite");
    const { default: tailwind } = await import("@tailwindcss/vite");
    const { build: bundle } = await import("esbuild");
    const styles = await build({
      configFile: false, logLevel: "silent", plugins: [tailwind()],
      build: { write: false, assetsInlineLimit: Infinity, rollupOptions: { input: "src/design/tokens.css" } },
    });
    const sheet = [styles].flat().flatMap(s => s.output).find(file => file.fileName.endsWith(".css"));
    const { outputFiles } = await bundle({
      stdin: { contents: 'import { renderConnections } from "./tests/helpers/google-sign-in-app.mjs"; renderConnections(window.seed);', resolveDir: process.cwd() },
      bundle: true, format: "esm", write: false, minify: true, jsx: "automatic",
    });
    const browser = await chromium.launch({ channel: "chrome", headless: true });
    t.after(() => browser.close());
    const mail = seedConnections().find(c => c.app === "imap-mail");
    const seed = {
      settings: defaultSettings(), plugins: [], otherApps: [], runtime: { composioConnected: false },
      connections: [{ ...mail, state: "ready", access: "ask", readPolicy: "allow" }],
    };
    for (const [width, height] of [[1280, 800], [360, 490]]) {
      const page = await browser.newPage({ viewport: { width, height }, hasTouch: width < 640, reducedMotion: "reduce" });
      await page.route("**/*", route => route.request().resourceType() === "document"
        ? route.fulfill({ contentType: "text/html", body: '<!doctype html><div id="root"></div>' })
        : route.abort());
      await page.goto("https://app.example.test");
      await page.addStyleTag({ content: sheet.source });
      await page.evaluate(seed => {
        window.seed = seed;
        window.fetch = async () => Response.json({ garmin: [], oura: [], connectorReads: [], desktopReads: [] });
      }, seed);
      await page.addScriptTag({ type: "module", content: outputFiles[0].text });
      await page.getByRole("button", { name: en["connections.detailsAria"].replace("{name}", mail.name) }).click({ timeout: 6000 });
      await page.getByRole("dialog").waitFor({ timeout: 6000 });
      for (const [size, root] of [["small", 15], ["default", 16], ["large", 17.5]]) {
        await page.evaluate(size => { document.documentElement.dataset.text = size; }, size);
        await page.waitForFunction(expected => parseFloat(getComputedStyle(document.documentElement).fontSize) === expected, root, { timeout: 2000 });
        const groups = await page.evaluate(async labels => {
          await document.fonts.ready;
          await Promise.all(document.getAnimations().filter(a => a.effect.getTiming().iterations !== Infinity).map(a => a.finished));
          const style = node => {
            const s = getComputedStyle(node);
            return [s.fontFamily, parseFloat(s.fontSize), s.fontWeight, s.lineHeight, node.getBoundingClientRect().left];
          };
          return labels.map(label => {
            const group = [...document.querySelectorAll('[role=dialog] [role=radiogroup]')].find(g => g.getAttribute("aria-label") === label);
            const section = group.closest("section");
            return {
              heading: style(section.querySelector("h2")), hint: style(section.querySelector("p")),
              options: [...group.querySelectorAll('[role=radio]')].map(radio => {
                const label = radio.lastElementChild.firstElementChild;
                return { label: style(label), hint: label.nextElementSibling && style(label.nextElementSibling), overflow: radio.scrollWidth - radio.clientWidth };
              }),
            };
          });
        }, [en["connections.readPolicy.title"], en["connections.changes"]]);
        const context = width + "px / " + size;
        const checkSize = (style, rem, role) => {
          const px = root * rem;
          assert.ok(Math.abs(style[1] - px) < 0.001, context + " " + role + " expected " + px + "px, got " + style[1] + "px");
        };
        const [reads, changes] = groups;
        assert.deepEqual(reads.heading, changes.heading, context);
        assert.deepEqual(reads.hint, changes.hint, context);
        checkSize(reads.heading, 0.9375, "heading");
        checkSize(reads.hint, 0.8125, "hint");
        const expected = reads.options[0].label;
        assert.match(expected[0], /Inter Variable/);
        checkSize(expected, 0.9375, "option label");
        assert.equal(reads.heading[0], expected[0], context);
        assert.equal(reads.hint[0], expected[0], context);
        assert.equal(reads.heading[2], "600", context);
        assert.equal(reads.hint[2], "400", context);
        assert.equal(expected[2], "500", context);
        for (const group of groups) {
          assert.equal(group.options.length, 3);
          for (const option of group.options) {
            assert.deepEqual(option.label, expected, context);
            assert.ok(option.overflow <= 1, context);
            if (group === changes) assert.deepEqual(option.hint.slice(0, 4), reads.hint.slice(0, 4), context);
          }
        }
      }
      await page.close();
    }
  });
}
