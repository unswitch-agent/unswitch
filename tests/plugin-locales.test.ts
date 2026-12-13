import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { loadPluginLocales, pluginLocale } from "../server/core/plugin-locales.ts";

test("plugin manifests discover valid sibling translations without a per-language registration", (ctx) => {
  const root = mkdtempSync(join(tmpdir(), "plugin-locales-"));
  ctx.after(() => rmSync(root, { recursive: true, force: true }));
  const moduleUrl = pathToFileURL(join(root, "manifest.ts")).href;
  assert.deepEqual(loadPluginLocales(moduleUrl), {});

  const directory = join(root, "locales");
  mkdirSync(directory);
  const bulgarian = { name: "Браузър", tags: ["уеб"] };
  const chinese = { description: "網站" };
  writeFileSync(join(directory, "bg.json"), JSON.stringify(bulgarian));
  writeFileSync(join(directory, "zh-Hant-TW.json"), JSON.stringify(chinese));
  writeFileSync(join(directory, "fr.json"), "{");
  writeFileSync(join(directory, "es.json"), '{"tags":42}');
  writeFileSync(join(directory, "de.json"), "null");
  writeFileSync(join(directory, "__proto__.json"), JSON.stringify(bulgarian));
  writeFileSync(join(directory, "ja.txt"), JSON.stringify(chinese));
  mkdirSync(join(directory, "it.json"));

  assert.deepEqual(loadPluginLocales(moduleUrl), { bg: bulgarian, "zh-Hant-TW": chinese });
});

test("optional plugin translations prefer the exact region, then script, then language", () => {
  const locales = { zh: { name: "Base" }, "zh-Hant": { name: "Script" }, "zh-Hant-TW": { name: "Region" } };
  assert.equal(pluginLocale(locales, "zh-Hant-TW")?.name, "Region");
  assert.equal(pluginLocale(locales, "zh-Hant-HK")?.name, "Script");
  assert.equal(pluginLocale(locales, "zh-Hans")?.name, "Base");
  assert.equal(pluginLocale(locales, "bg"), undefined);
});
