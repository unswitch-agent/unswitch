// Declarative skill loader.
//
// Discovers zero-code SKILL.md files from:
//   1. Built-in skills:  <APP_ROOT>/skills/<id>/SKILL.md
//   2. User custom skills: <DATA_DIR>/skills/<id>/SKILL.md
//
// Each skill folder may also contain:
//   - `locales/<locale>.json` (e.g. `locales/pt-BR.json`) to localize display fields
//   - `references/<name>.md` (plain-text Markdown/txt reference guides loaded on demand)

import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BRAND, localeParents, normalizeLocale } from "../../shared/brand.ts";
import { type ConnectionRequirement, isConnectionRequirement } from "../../shared/connection-requirements.ts";
import { resolveSkillCategory } from "../../shared/skill-categories.ts";
import type { ExtensionSource, SkillReferenceDoc } from "../../shared/types.ts";
import { DATA_DIR } from "../store/db.ts";
import { scrubLogMessage } from "../store/private.ts";
import { parseFrontmatter } from "./frontmatter.ts";

export const BUILTIN_SKILLS_DIR = fileURLToPath(new URL("../../skills", import.meta.url));
export const USER_SKILLS_DIR = () => join(DATA_DIR, "skills");
const MAX_SKILL_BYTES = 128 * 1024;
const MAX_REFERENCES_PER_SKILL = 24;
const SAFE_REFERENCE_NAME = /^[a-z0-9][a-z0-9._-]{0,63}\.(?:md|txt)$/i;

function readRegularFileUtf8(file: string): string | null {
  let fd: number | undefined;
  try {
    // The lexical path is rooted at a canonical skill directory. Check intermediate links too.
    if (realpathSync(file) !== file) return null;
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_SKILL_BYTES) return null;
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) return null;
      offset += count;
    }
    return bytes.toString("utf8");
  } catch { return null; }
  finally { if (fd !== undefined) closeSync(fd); }
}

export interface SkillLocaleOverlay {
  name?: string;
  description?: string;
  category?: string;
  tags?: string[];
  attribution?: string;
  about?: string;
  does?: string[];
  examples?: string[];
  instructions?: string;
}

export interface LoadedSkill {
  id: string;
  name: string;
  description: string;
  category: string;
  categoryId: string;
  tags: string[];
  version: string;
  publisher: string;
  license?: string;
  attribution?: string;
  requires: ConnectionRequirement[];
  defaultEnabled: boolean;
  source: ExtensionSource;
  about?: string;
  does?: string[];
  examples?: string[];
  instructions: string;
  referenceNames: string[];
  dir: string;
}

const asString = (v: unknown, fallback = "") => (typeof v === "string" && v.trim() ? v.trim() : fallback);
const asList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim()) : []);

function canonicalReferencesDir(skillDir: string): string | null {
  try {
    if (!lstatSync(skillDir).isDirectory()) return null;
    const canonSkill = realpathSync(skillDir);
    const refsDir = join(canonSkill, "references");
    if (!lstatSync(refsDir).isDirectory()) return null;
    if (realpathSync(refsDir) !== refsDir) return null;
    return refsDir;
  } catch {
    return null;
  }
}

/** Lists validated read-only reference filenames (`*.md` / `*.txt`) under `<skillDir>/references/`. */
export function listSkillReferences(skillDir: string): string[] {
  const refsDir = canonicalReferencesDir(skillDir);
  if (!refsDir) return [];
  let entries;
  try {
    entries = readdirSync(refsDir, { withFileTypes: true, encoding: "utf8" });
  } catch {
    return [];
  }
  const names: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || entry.name.startsWith(".") || !SAFE_REFERENCE_NAME.test(entry.name)) continue;
    names.push(entry.name);
    if (names.length >= MAX_REFERENCES_PER_SKILL) break;
  }
  return names.sort((a, b) => a.localeCompare(b));
}

/** Reads a single validated reference file inside `<skillDir>/references/`. Returns null on any invalid or symlinked path. */
export function readSkillReference(skillDir: string, name: string): string | null {
  const trimmed = String(name ?? "").trim();
  if (!SAFE_REFERENCE_NAME.test(trimmed)) return null;
  const refsDir = canonicalReferencesDir(skillDir);
  if (!refsDir) return null;
  return readRegularFileUtf8(join(refsDir, trimmed));
}

/** Reads all valid reference guides in `<skillDir>/references/` for transparent inspection in SkillDetails. */
export function readAllSkillReferences(skillDir: string): SkillReferenceDoc[] {
  const docs: SkillReferenceDoc[] = [];
  for (const name of listSkillReferences(skillDir)) {
    const content = readSkillReference(skillDir, name);
    if (content !== null) docs.push({ name, content });
  }
  return docs;
}

function readLocaleOverlay(dir: string, locale?: string): SkillLocaleOverlay | null {
  const code = normalizeLocale(locale);
  if (code === BRAND.defaultLocale) return null;
  for (const tag of localeParents(code)) {
    const file = join(dir, "locales", `${tag}.json`);
    const raw = readRegularFileUtf8(file);
    if (raw === null) continue;
    try {
      const parsed = JSON.parse(raw) as SkillLocaleOverlay;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch (err) {
      console.warn("[skills] invalid locale file:", scrubLogMessage(err));
    }
  }
  return null;
}

/** Loads a single skill directory containing SKILL.md. Returns null if invalid. */
export function loadSkillFromDir(dir: string, folderName: string, source: ExtensionSource, locale?: string): LoadedSkill | null {
  let canonicalDir: string;
  try {
    canonicalDir = realpathSync(dir);
    if (canonicalDir !== dir) return null;
  } catch {
    return null;
  }
  const raw = readRegularFileUtf8(join(canonicalDir, "SKILL.md"));
  if (raw === null) return null;
  const { data, body } = parseFrontmatter(raw);
  const id = asString(data.id, folderName).toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)) return null;
  const name = asString(data.name);
  const description = asString(data.description);
  if (!name || !description || !body) return null;

  const requires = asList(data.requires).filter(isConnectionRequirement);
  const overlay = readLocaleOverlay(canonicalDir, locale);
  const { categoryId, category } = resolveSkillCategory(asString(data.category), locale, overlay?.category);
  const baseTags = asList(data.tags);
  const locTags = asList(overlay?.tags);
  const tags = [...new Set([...baseTags, ...locTags])];

  return {
    id,
    name: asString(overlay?.name, name),
    description: asString(overlay?.description, description),
    category,
    categoryId,
    tags,
    version: asString(data.version, "1.0.0"),
    publisher: asString(data.publisher, source === "user" ? "local" : BRAND.id),
    license: asString(data.license) || undefined,
    attribution: asString(overlay?.attribution, asString(data.attribution)) || undefined,
    requires,
    defaultEnabled: source === "built-in" && data.defaultEnabled === true,
    source,
    about: asString(overlay?.about, asString(data.about)) || undefined,
    does: asList(overlay?.does).length ? asList(overlay?.does) : asList(data.does).length ? asList(data.does) : undefined,
    examples: asList(overlay?.examples).length ? asList(overlay?.examples) : asList(data.examples).length ? asList(data.examples) : undefined,
    instructions: asString(overlay?.instructions, body),
    referenceNames: listSkillReferences(canonicalDir),
    dir: canonicalDir,
  };
}

function scanSkillsDir(root: string, source: ExtensionSource, locale?: string): LoadedSkill[] {
  try {
    if (!lstatSync(root).isDirectory()) return [];
    root = realpathSync(root);
  } catch { return []; }
  const skills: LoadedSkill[] = [];
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true, encoding: "utf8" });
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const loaded = loadSkillFromDir(join(root, entry.name), entry.name, source, locale);
    if (loaded) skills.push(loaded);
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name));
}

const builtInCache = new Map<string, readonly LoadedSkill[]>();

/** Only tests use this. @internal */
export function clearBuiltInSkillsCache(): void {
  builtInCache.clear();
}

function getBuiltInSkills(locale?: string, customRoot?: string): LoadedSkill[] {
  if (customRoot) return scanSkillsDir(customRoot, "built-in", locale);
  const key = normalizeLocale(locale);
  const cached = builtInCache.get(key);
  if (cached) return [...cached];
  const scanned = scanSkillsDir(BUILTIN_SKILLS_DIR, "built-in", key);
  builtInCache.set(key, scanned);
  return [...scanned];
}

/**
 * Discovers all declarative skills: built-in (`skills/`) plus user-added (`<DATA_DIR>/skills/`).
 * Built-in IDs take precedence so a user folder cannot shadow a built-in skill unexpectedly.
 */
export function discoverSkills(
  locale?: string,
  roots: { builtin?: string; user?: string } = {},
  reservedIds?: Iterable<string>,
): LoadedSkill[] {
  const builtin = getBuiltInSkills(locale, roots.builtin);
  const seen = new Set(builtin.map((s) => s.id));
  if (reservedIds) {
    for (const id of reservedIds) seen.add(id.toLowerCase());
  }
  const custom = scanSkillsDir(roots.user ?? USER_SKILLS_DIR(), "user", locale).filter(skill => {
    if (seen.has(skill.id)) return false;
    seen.add(skill.id);
    return true;
  });
  return [...builtin, ...custom];
}
