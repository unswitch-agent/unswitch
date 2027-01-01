#!/usr/bin/env -S npx tsx
/**
 * Audits multilingual completeness across UI catalogs, brand copy, built-in skills, and plugins.
 * Useful when adding new languages or updating copy.
 *
 * Usage:
 *   npm run check-locales
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { BRAND, SUPPORTED_LOCALES } from "../shared/brand.ts";
import { PLUGIN_IDS, type PluginId } from "../shared/capabilities.ts";
import { canonicalSkillCategory, resolveSkillCategory } from "../shared/skill-categories.ts";
import { parseFrontmatter } from "../server/core/frontmatter.ts";
import type { BuiltInPluginManifest } from "../server/core/plugins.ts";
import { seedConnections } from "../server/store/seed.ts";
import { BROWSER_MANIFEST } from "../plugins/browser/manifest.ts";
import { FASTFORWARD_MANIFEST } from "../plugins/fastforward/manifest.ts";
import { HOSTED_APPS_MANIFEST } from "../plugins/hosted-apps/manifest.ts";
import { GARMIN_MANIFEST } from "../plugins/garmin/manifest.ts";
import { MUSIC_MANIFEST } from "../plugins/music/manifest.ts";
import { OURA_MANIFEST } from "../plugins/oura/manifest.ts";
import { TELEGRAM_MANIFEST } from "../plugins/telegram/manifest.ts";
import { SLACK_CHANNEL_MANIFEST } from "../plugins/slack-channel/manifest.ts";
import { TELEBEE_MANIFEST } from "../plugins/telebee/manifest.ts";
import { NEXT_CLICKS_MANIFEST } from "../plugins/next-clicks/manifest.ts";
import { OPENBUDGET_MANIFEST } from "../plugins/openbudget/manifest.ts";
import { SHOP_MANIFEST } from "../plugins/shop/manifest.ts";
import { PODCAST_MANIFEST } from "../plugins/podcast/manifest.ts";
import { STANDUP_MANIFEST } from "../plugins/standup/manifest.ts";
import { VISUALS_MANIFEST } from "../plugins/visuals/manifest.ts";
import { en } from "../src/locales/en.ts";
import { hasCatalog, uiCatalog, uiLabels } from "../src/locales/index.ts";
import { pageWords } from "../src/locales/pages/index.ts";
import { pagesEn } from "../src/locales/pages/en.ts";
import { labelVariables } from "../shared/labels.ts";
import { RUNTIME_CATALOGS } from "../shared/messages.ts";
import { auditCatalog } from "./locale-audit.ts";
import { auditSkillConnectionCopy, auditSkillRequirements } from "./skill-connection-audit.ts";

const MAX_UI_COPY_CHARS = 140;

const PLUGIN_MANIFESTS: Record<PluginId, BuiltInPluginManifest> = {
  podcast: PODCAST_MANIFEST,
  standup: STANDUP_MANIFEST,
  music: MUSIC_MANIFEST,
  visuals: VISUALS_MANIFEST,
  fastforward: FASTFORWARD_MANIFEST,
  browser: BROWSER_MANIFEST,
  garmin: GARMIN_MANIFEST,
  oura: OURA_MANIFEST,
  telegram: TELEGRAM_MANIFEST,
  "slack-channel": SLACK_CHANNEL_MANIFEST,
  telebee: TELEBEE_MANIFEST,
  "next-clicks": NEXT_CLICKS_MANIFEST,
  openbudget: OPENBUDGET_MANIFEST,
  shop: SHOP_MANIFEST,
  "hosted-apps": HOSTED_APPS_MANIFEST,
};

function isNonEmptyStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string" && item.trim().length > 0);
}

let errors = 0;
const checkedSkillFiles = new Set<string>();
const seen = new Set<string>();
for (const { code, label, languageName } of SUPPORTED_LOCALES) {
  const copy = BRAND.copy[code];
  if (!copy || !label.trim() || !languageName.trim() ||
      ![copy.name, copy.tagline, copy.description, copy.assistantRole].every(value => value?.trim()) ||
      seen.has(code) || Intl.getCanonicalLocales(code)[0] !== code) {
    console.error(`[FAIL] Invalid or duplicate locale, label or brand copy for ${code} in shared/brand.ts`);
    errors++;
  }
  seen.add(code);
  const pages = pageWords(code);
  if (!hasCatalog(code) || !RUNTIME_CATALOGS[code] || !pages) {
    console.error(`[FAIL] Missing UI or runtime catalog for ${code}`);
    errors++;
    continue;
  }
  for (const [name, base, catalog, labels, max] of [
    ["UI", en, uiCatalog(code), uiLabels(code), MAX_UI_COPY_CHARS],
    ["Pages", pagesEn, pages, uiLabels(code), MAX_UI_COPY_CHARS],
    ["Runtime", RUNTIME_CATALOGS.en, RUNTIME_CATALOGS[code], labelVariables(code), undefined],
  ] as const) {
    const issues = auditCatalog(base, catalog, labels, max);
    for (const issue of issues) console.error(`[FAIL] ${name} ${code} · ${issue}`);
    errors += issues.length;
    if (!issues.length) console.log(`[OK]   ${name} catalog ${code}: ${Object.keys(base).length} keys, plural forms and placeholders match`);
  }

  if (code === BRAND.defaultLocale) continue;

  // Check skill overlays, structure, zero-code policy, and model-agnostic content
  const skillDirs = readdirSync("skills", { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  const ALLOWED_SKILL_EXTS = new Set([".md", ".txt", ".json"]);
  const FORBIDDEN_SKILL_PATTERNS: readonly [RegExp, string][] = [
    [/\bclaude\b/i, "Claude reference"],
    [/\bcowork\b/i, "Cowork reference"],
    [/~{2}(?![^\n~]+~{2})[a-z][a-z0-9 _-]*/i, "Cowork ~~placeholder"],
    [/\$\{CLAUDE_PLUGIN_ROOT\}/, "CLAUDE_PLUGIN_ROOT variable"],
    [/\bCONNECTORS\.md\b/, "CONNECTORS.md reference"],
    [/\bCLAUDE\.md\b/, "CLAUDE.md reference"],
  ];
  let skillOk = 0;
  for (const dir of skillDirs) {
    const skillRoot = join("skills", dir);
    const mdPath = join(skillRoot, "SKILL.md");
    if (!existsSync(mdPath)) {
      console.error(`[FAIL] Missing SKILL.md: ${mdPath}`);
      errors++;
      continue;
    }
    const rawMd = readFileSync(mdPath, "utf8");
    const parsedMd = parseFrontmatter(rawMd);
    if (typeof parsedMd.data.category === "string" && !canonicalSkillCategory(parsedMd.data.category)) {
      console.error(`[FAIL] Non-canonical category "${parsedMd.data.category}" in ${mdPath}`);
      errors++;
    }
    const filesToScan: string[] = [mdPath];
    const walkSkill = (current: string) => {
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        const full = join(current, entry.name);
        if (entry.isDirectory()) {
          walkSkill(full);
          continue;
        }
        const ext = extname(entry.name).toLowerCase();
        if (!ALLOWED_SKILL_EXTS.has(ext) || !statSync(full).isFile()) {
          console.error(`[FAIL] Non-declarative file in built-in skill: ${full}`);
          errors++;
        } else if (ext === ".md" || ext === ".txt") {
          if (full !== mdPath) filesToScan.push(full);
        }
      }
    };
    walkSkill(skillRoot);
    for (const fileToScan of filesToScan) {
      if (checkedSkillFiles.has(fileToScan)) continue;
      checkedSkillFiles.add(fileToScan);
      const content = fileToScan === mdPath ? rawMd : readFileSync(fileToScan, "utf8");
      const issues = auditSkillConnectionCopy(dir, parsedMd.data.requires, content);
      if (fileToScan === mdPath) issues.push(...auditSkillRequirements(parsedMd.data.requires));
      for (const issue of issues) console.error(`[FAIL] ${fileToScan} · ${issue}`);
      errors += issues.length;
      for (const [pattern, label] of FORBIDDEN_SKILL_PATTERNS) {
        if (pattern.test(content)) {
          console.error(`[FAIL] Prohibited ${label} in ${fileToScan}`);
          errors++;
        }
      }
    }

    const file = join(skillRoot, "locales", `${code}.json`);
    if (!existsSync(file)) {
      console.error(`[FAIL] Missing skill translation: ${file}`);
      errors++;
      continue;
    }
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      const issues = auditSkillConnectionCopy(dir, parsedMd.data.requires, JSON.stringify(parsed));
      if (Object.hasOwn(parsed, "requires")) issues.push("declare requires only in SKILL.md");
      for (const issue of issues) console.error(`[FAIL] ${file} · ${issue}`);
      errors += issues.length;
      if (typeof parsed.name !== "string" || !parsed.name.trim() || typeof parsed.description !== "string" || !parsed.description.trim() || typeof parsed.category !== "string" || !parsed.category.trim()) {
        console.error(`[FAIL] Invalid skill translation (missing name/description/category): ${file}`);
        errors++;
      } else if (typeof parsedMd.data.category === "string" && parsed.category !== resolveSkillCategory(parsedMd.data.category, code).category) {
        console.error(`[FAIL] Skill category must match the registered translation of ${parsedMd.data.category}: ${file}`);
        errors++;
      } else if (
        typeof parsed.about !== "string"
        || !parsed.about.trim()
        || !isNonEmptyStringArray(parsed.tags)
        || !isNonEmptyStringArray(parsed.does)
        || !isNonEmptyStringArray(parsed.examples)
      ) {
        console.error(`[FAIL] Invalid skill translation (empty about/tags/does/examples): ${file}`);
        errors++;
      } else {
        skillOk++;
      }
    } catch (err) {
      console.error(`[FAIL] Invalid JSON in ${file}: ${err instanceof Error ? err.message : err}`);
      errors++;
    }
  }
  console.log(`[OK]   Skill overlays ${code}: ${skillOk}/${skillDirs.length} valid`);

  // Check plugin overlays
  const pluginDirs = PLUGIN_IDS;
  let pluginOk = 0;
  for (const dir of pluginDirs) {
    const file = join("plugins", dir, "locales", `${code}.json`);
    if (!existsSync(file)) {
      console.error(`[FAIL] Missing plugin translation: ${file}`);
      errors++;
      continue;
    }
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      if (typeof parsed.name !== "string" || typeof parsed.description !== "string") {
        console.error(`[FAIL] Invalid plugin translation (missing name/description): ${file}`);
        errors++;
      } else if (!PLUGIN_MANIFESTS[dir].locales?.[code]) {
        console.error(`[FAIL] Invalid or undiscovered plugin translation: ${file}`);
        errors++;
      } else if (parsed.description.length > MAX_UI_COPY_CHARS) {
        console.error(`[FAIL] Plugin description exceeds ${MAX_UI_COPY_CHARS} chars (${parsed.description.length}): ${file}`);
        errors++;
      } else {
        pluginOk++;
      }
    } catch (err) {
      console.error(`[FAIL] Invalid JSON in ${file}: ${err instanceof Error ? err.message : err}`);
      errors++;
    }
  }
  console.log(`[OK]   Plugin overlays ${code}: ${pluginOk}/${pluginDirs.length} valid`);
}

let descFail = 0;
for (const id of PLUGIN_IDS) {
  const desc = PLUGIN_MANIFESTS[id].description.trim();
  if (!desc || desc.length > MAX_UI_COPY_CHARS) {
    console.error(`[FAIL] Plugin manifest description invalid/over ${MAX_UI_COPY_CHARS} chars (${desc.length}): plugins/${id}/manifest.ts`);
    errors++;
    descFail++;
  }
}
const seeded = seedConnections();
for (const conn of seeded) {
  const desc = conn.description.trim();
  if (!desc || desc.length > MAX_UI_COPY_CHARS) {
    console.error(`[FAIL] Seeded connection description invalid/over ${MAX_UI_COPY_CHARS} chars (${desc.length}): ${conn.app}`);
    errors++;
    descFail++;
  }
}
if (descFail === 0) {
  console.log(`[OK]   Manifests & seeded connections (${PLUGIN_IDS.length} plugins, ${seeded.length} apps) <= ${MAX_UI_COPY_CHARS} chars`);
}

console.log("");
if (errors > 0) {
  console.error(`Locale audit failed with ${errors} issue(s).`);
  process.exit(1);
}
console.log("All locales are complete and consistent.");
