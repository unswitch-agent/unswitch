import { readdirSync, readFileSync } from "node:fs";
import { localeParents } from "../../shared/brand.ts";

export interface PluginLocaleOverlay {
  name?: string;
  description?: string;
  category?: string;
  tags?: string[];
  about?: string;
  does?: string[];
  examples?: string[];
  adds?: string;
}

export function pluginLocale(locales: Record<string, PluginLocaleOverlay> | undefined, locale: string): PluginLocaleOverlay | undefined {
  if (!locales) return;
  for (const tag of localeParents(locale)) {
    if (Object.hasOwn(locales, tag)) return locales[tag];
  }
}

function isOverlay(value: unknown): value is PluginLocaleOverlay {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.entries(value).every(([key, field]) =>
    ["tags", "does", "examples"].includes(key)
      ? Array.isArray(field) && field.every(item => typeof item === "string" && item.trim())
      : ["name", "description", "category", "about", "adds"].includes(key) && typeof field === "string" && field.trim(),
  );
}

/** Discover overlays next to a plugin manifest, independently of the app's enabled languages. */
export function loadPluginLocales(moduleUrl: string): Record<string, PluginLocaleOverlay> {
  const directory = new URL("./locales/", moduleUrl);
  const locales: Record<string, PluginLocaleOverlay> = {};
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return locales; // Overlays are optional. The manifest supplies English defaults.
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const code = entry.name.slice(0, -5);
    try {
      if (Intl.getCanonicalLocales(code)[0] !== code) continue;
      const overlay: unknown = JSON.parse(readFileSync(new URL(entry.name, directory), "utf8"));
      if (isOverlay(overlay)) locales[code] = overlay;
    } catch {
      // A malformed tag or unreadable overlay must not disable other languages.
      continue;
    }
  }
  return locales;
}
