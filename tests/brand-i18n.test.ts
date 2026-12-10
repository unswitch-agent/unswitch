import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BRAND, brandCopy, localeInfo, normalizeLocale, SUPPORTED_LOCALES } from "../shared/brand.ts";
import { interpolate } from "../shared/i18n.ts";
import { en } from "../src/locales/en.ts";
import { ptBR } from "../src/locales/pt-BR.ts";

function placeholders(str: string): string[] {
  return [...new Set([...str.matchAll(/\{(\w+)\}/g)].map((m) => m[1]))].sort();
}

describe("brand configuration and multilingual catalogs", () => {
  it("normalizes locale variants and resolves brand copy", () => {
    assert.equal(normalizeLocale(undefined), "en");
    assert.equal(normalizeLocale("en-US"), "en");
    assert.equal(normalizeLocale("pt"), "pt-BR");
    assert.equal(normalizeLocale("pt-PT"), "pt-BR");
    assert.equal(normalizeLocale("pt-BR"), "pt-BR");
    assert.equal(normalizeLocale("fr-FR"), "en");

    for (const loc of SUPPORTED_LOCALES) {
      const copy = brandCopy(loc.code);
      assert.ok(copy.name.length > 0);
      assert.ok(copy.tagline.length > 0);
      assert.equal(localeInfo(loc.code).code, loc.code);
    }
  });

  it("interpolates variables", () => {
    assert.equal(interpolate("Hello {name}, {count} items", { name: "Mat", count: 3 }), "Hello Mat, 3 items");
    assert.equal(interpolate("Keep {unknown}", { name: "Mat" }), "Keep {unknown}");
  });

  it("keeps 100% key and {placeholder} parity between en and pt-BR UI catalogs", () => {
    const enKeys = Object.keys(en).sort();
    const ptKeys = Object.keys(ptBR).sort();
    assert.deepEqual(ptKeys, enKeys);

    for (const key of enKeys as (keyof typeof en)[]) {
      assert.ok(en[key].trim().length > 0, `en.${key} must be non-empty`);
      assert.ok(ptBR[key].trim().length > 0, `pt-BR.${key} must be non-empty`);
      assert.deepEqual(
        placeholders(ptBR[key]),
        placeholders(en[key]),
        `Placeholder mismatch for key "${key}": en=${JSON.stringify(placeholders(en[key]))}, pt-BR=${JSON.stringify(placeholders(ptBR[key]))}`,
      );
    }
  });

  it("has valid JSON locale overlays for every built-in skill and plugin", () => {
    const skillDirs = readdirSync("skills", { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
    assert.ok(skillDirs.length >= 4);
    for (const dir of skillDirs) {
      const raw = readFileSync(join("skills", dir, "locales", "pt-BR.json"), "utf8");
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      assert.equal(typeof parsed.name, "string", `skills/${dir}/locales/pt-BR.json missing name`);
      assert.equal(typeof parsed.description, "string", `skills/${dir}/locales/pt-BR.json missing description`);
    }

    const pluginDirs = readdirSync("plugins", { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
    assert.ok(pluginDirs.length >= 3);
    for (const dir of pluginDirs) {
      const parsed = JSON.parse(readFileSync(join("plugins", dir, "locales", "pt-BR.json"), "utf8")) as Record<string, unknown>;
      assert.equal(typeof parsed.name, "string", `plugins/${dir}/locales/pt-BR.json missing name`);
      assert.equal(typeof parsed.description, "string", `plugins/${dir}/locales/pt-BR.json missing description`);
    }
    assert.equal(BRAND.defaultLocale, "en");
  });
});
