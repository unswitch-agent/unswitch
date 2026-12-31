import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { BRAND, brandCopy, localeInfo, normalizeLocale, SUPPORTED_LOCALES } from "../shared/brand.ts";
import { interpolate } from "../shared/i18n.ts";
import { labelVariables } from "../shared/labels.ts";
import { message, RUNTIME_CATALOGS } from "../shared/messages.ts";
import { resolveSkillCategory } from "../shared/skill-categories.ts";
import { voicePreviewText } from "../shared/voice.ts";
import { en } from "../src/locales/en.ts";
import { hasCatalog, translate, uiCatalog, uiLabels } from "../src/locales/index.ts";
import { auditCatalog } from "../scripts/locale-audit.ts";

describe("brand configuration and multilingual catalogs", () => {
  it("normalizes locale variants and resolves brand copy", () => {
    assert.equal(normalizeLocale(undefined), "en");
    assert.equal(normalizeLocale("en-US"), "en");
    assert.equal(normalizeLocale("pt"), "pt-BR");
    assert.equal(normalizeLocale(" PT_br "), "pt-BR");
    assert.equal(normalizeLocale("pt-BR-x-test"), "pt-BR");
    assert.equal(normalizeLocale("bg_BG"), "bg");
    assert.equal(normalizeLocale("und"), BRAND.defaultLocale);

    for (const { code } of SUPPORTED_LOCALES) {
      assert.ok(brandCopy(code).name.trim());
      assert.ok(brandCopy(code).tagline.trim());
      assert.equal(localeInfo(code.toUpperCase()).code, code);
      assert.equal(normalizeLocale(code + "-x-test"), code);
    }
  });

  it("selects cardinal forms for each language, with an other fallback and single-pass interpolation", () => {
    const forms = { one: "{count} item", few: "few", many: "many", other: "{count} items" };
    assert.equal(interpolate(forms, { count: 0 }), "0 items");
    assert.equal(interpolate(forms, { count: 1 }, "bg"), "1 item");
    assert.equal(interpolate(forms, { count: 2 }, "bg"), "2 items");
    assert.equal(interpolate(forms, { count: 2 }, "pl"), "few");
    assert.equal(interpolate(forms, { count: 5 }, "pl"), "many");
    assert.equal(interpolate({ other: "items" }, { count: 1 }, "en"), "items");
    assert.equal(interpolate(forms), "{count} items");
    assert.equal(interpolate("Hello {name}, {unknown}", { name: "{unknown}", count: 3 }), "Hello {unknown}, {unknown}");
    assert.equal(translate("en", "projects.memoryCount", { count: 1 }), "1 memory");
    assert.equal(translate("pt-BR", "projects.memoryCount", { count: 2 }), "2 memórias");
    assert.equal(translate("bg", "projects.chatCount", { count: 1 }), "1 чат");
    assert.equal(translate("bg", "projects.chatCount", { count: 2 }), "2 чата");
    assert.equal(message("bg", "timeout.steps", { count: 2 }), "Завършени са 2 стъпки");
    assert.equal(resolveSkillCategory("Бележки и знания", "bg").categoryId, "notes");
    assert.equal(message("pt-BR", "connector.read.files", { count: 2, app: "Gmail" }), "Ler 2 arquivos de Gmail?");
    assert.equal(message("en", "timeout.steps", { count: 1 }), "1 step completed");
    assert.equal(resolveSkillCategory("Проектни бележки").categoryId, "custom:проектни-бележки");
  });

  it("reports missing, invalid and overlong forms including expanded labels", () => {
    const base = { key: { one: "{name}", other: "{count} {name}" } };
    assert.match(auditCatalog(base, {}, {}).join(), /missing key/);
    assert.match(auditCatalog(base, { key: { other: "{name}" } }, {}).join(), /placeholder mismatch/);
    assert.match(auditCatalog(base, { key: { few: "", other: "{count} {name}" } }, {}).join(), /key.few: empty/);
    assert.match(auditCatalog(base, { key: "{count} {name}" }, {}).join(), /missing plural/);
    assert.match(auditCatalog(base, base, { name: "x".repeat(141) }, 140).join(), /exceeds 140/);
    assert.deepEqual(auditCatalog(base, { key: { few: "{name}", other: "{count} {name}" } }, {}), []);
  });

  it("keeps the settings guide synchronized with navigation labels in every registered language", () => {
    const settingsMapDoc = readFileSync(new URL("../skills/unswitch-guide/references/settings-map.md", import.meta.url), "utf8");
    const navAndSettingsKeys = [
      "nav.projects",
      "nav.files",
      "nav.notes",
      "nav.schedules",
      "nav.connections",
      "nav.skills",
      "nav.memory",
      "nav.settings",
      "settings.nav.model",
      "settings.nav.personality",
      "settings.nav.notes",
      "settings.nav.voice",
      "settings.nav.appearance",
      "settings.nav.computer",
      "settings.nav.privacy",
      "settings.nav.help",
      "settings.nav.advanced",
    ] as const;

    for (const key of navAndSettingsKeys) {
      for (const { code: locale } of SUPPORTED_LOCALES) {
        const label = translate(locale, key);
        assert.ok(
          settingsMapDoc.includes(label),
          `skills/unswitch-guide/references/settings-map.md missing ${locale} UI label "${label}" (${key})`,
        );
      }
    }
  });

  for (const { code } of SUPPORTED_LOCALES) {
    it(`checks ${code} catalogs, shared labels and voice preview against the runtime`, () => {
      assert.ok(hasCatalog(code));
      assert.deepEqual(auditCatalog(en, uiCatalog(code), uiLabels(code), 140), []);
      assert.deepEqual(auditCatalog(RUNTIME_CATALOGS.en, RUNTIME_CATALOGS[code], labelVariables(code)), []);
      const t = translate.bind(null, code);
      assert.equal(t("settings.voice.sampleSentence"), voicePreviewText(code));
      assert.ok(t("disclosure.resetAll").includes(t("connections.access.ask")));
      assert.ok(t("composio.lookup.attendedTrust").includes(t("disclosure.sensitive.trust")));
      assert.ok(message(code, "disclosure.high").includes(t("disclosure.sensitive.trust")));
      assert.ok(t("memory.row.expiryAlwaysNote").includes(t("memory.group.alwaysTitle")));
    });
  }
});
