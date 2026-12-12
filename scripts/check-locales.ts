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
import { BRAND, type Locale, SUPPORTED_LOCALES } from "../shared/brand.ts";
import { PLUGIN_IDS, type PluginId } from "../shared/capabilities.ts";
import { canonicalSkillCategory } from "../shared/skill-categories.ts";
import { parseFrontmatter } from "../server/core/frontmatter.ts";
import type { BuiltInPluginManifest } from "../server/core/plugins.ts";
import { seedConnections } from "../server/store/seed.ts";
import { BROWSER_MANIFEST } from "../plugins/browser/manifest.ts";
import { FASTFORWARD_MANIFEST } from "../plugins/fastforward/manifest.ts";
import { GARMIN_MANIFEST } from "../plugins/garmin/manifest.ts";
import { MUSIC_MANIFEST } from "../plugins/music/manifest.ts";
import { OURA_MANIFEST } from "../plugins/oura/manifest.ts";
import { PODCAST_MANIFEST } from "../plugins/podcast/manifest.ts";
import { STANDUP_MANIFEST } from "../plugins/standup/manifest.ts";
import { VISUALS_MANIFEST } from "../plugins/visuals/manifest.ts";
import { en } from "../src/locales/en.ts";
import { ptBR } from "../src/locales/pt-BR.ts";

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
};

function isNonEmptyStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string" && item.trim().length > 0);
}

const CATALOGS: Record<Locale, Record<string, string>> = {
  en,
  "pt-BR": ptBR,
};

function placeholders(str: string): string[] {
  return [...new Set([...str.matchAll(/\{(\w+)\}/g)].map((m) => m[1]))].sort();
}

let errors = 0;
const baseKeys = Object.keys(en).sort();
console.log(`\nChecking ${SUPPORTED_LOCALES.length} supported locales against ${baseKeys.length} base UI keys...\n`);

for (const loc of SUPPORTED_LOCALES) {
  const code = loc.code;
  const copy = BRAND.copy[code];
  if (!copy?.name || !copy?.tagline) {
    console.error(`[FAIL] shared/brand.ts missing brand copy for ${code}`);
    errors++;
  }

  const catalog = CATALOGS[code];
  if (!catalog) {
    console.error(`[FAIL] Missing UI catalog for ${code}`);
    errors++;
    continue;
  }

  const keys = Object.keys(catalog).sort();
  const missing = baseKeys.filter((k) => !(k in catalog));
  const extra = keys.filter((k) => !(k in en));
  const empty = keys.filter((k) => !catalog[k]?.trim());
  const badVars: string[] = [];

  for (const k of baseKeys) {
    if (!(k in catalog)) continue;
    const expected = placeholders(en[k as keyof typeof en]);
    const actual = placeholders(catalog[k]);
    if (expected.join(",") !== actual.join(",")) {
      badVars.push(`${k} (expected {${expected.join(", ")}}, got {${actual.join(", ")}})`);
    }
  }

  const overCap = keys.filter((k) => catalog[k].length > MAX_UI_COPY_CHARS);

  if (missing.length || extra.length || empty.length || badVars.length || overCap.length) {
    errors++;
    console.error(`[FAIL] UI catalog ${code}:`);
    if (missing.length) console.error(`       Missing (${missing.length}): ${missing.slice(0, 10).join(", ")}`);
    if (extra.length) console.error(`       Extra (${extra.length}): ${extra.slice(0, 10).join(", ")}`);
    if (empty.length) console.error(`       Empty (${empty.length}): ${empty.slice(0, 10).join(", ")}`);
    if (badVars.length) console.error(`       Placeholder mismatch (${badVars.length}): ${badVars.slice(0, 5).join("; ")}`);
    if (overCap.length) console.error(`       Exceeds ${MAX_UI_COPY_CHARS} chars (${overCap.length}): ${overCap.slice(0, 10).map((k) => `${k} (${catalog[k].length})`).join(", ")}`);
  } else {
    console.log(`[OK]   UI catalog ${code}: ${keys.length}/${baseKeys.length} keys & placeholders match (<= ${MAX_UI_COPY_CHARS} chars)`);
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
      const content = fileToScan === mdPath ? rawMd : readFileSync(fileToScan, "utf8");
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
      if (typeof parsed.name !== "string" || typeof parsed.description !== "string" || typeof parsed.category !== "string") {
        console.error(`[FAIL] Invalid skill translation (missing name/description/category): ${file}`);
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
  const pluginDirs = readdirSync("plugins", { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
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
