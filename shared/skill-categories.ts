// Canonical skill category registry shared between backend discovery, search, and UI.
// Custom user-defined categories pass through cleanly with stable slug IDs.

import { SUPPORTED_LOCALES } from "./brand.ts";
import { labelsForLocale } from "./messages.ts";

export const SKILL_CATEGORIES = [
  {
    id: "documents",
    aliases: ["documents", "documentos", "documents & design", "documentos e design", "documents & office", "documentos e office", "office", "files", "arquivos", "design"],
  },
  {
    id: "notes",
    aliases: ["notes", "notas", "knowledge", "conhecimento", "obsidian", "notes & knowledge", "notas e conhecimento"],
  },
  {
    id: "productivity",
    aliases: [
      "productivity", "produtividade", "productivity & comms", "produtividade e comunicacao",
      "email", "e-mail", "mail", "calendar", "calendario", "planning", "planejamento",
      "communication", "comunicacao", "comms", "writing", "escrita",
    ],
  },
  {
    id: "finance",
    aliases: ["finance", "financas", "accounting", "contabilidade", "finance & accounting", "financas e contabilidade"],
  },
  {
    id: "hr",
    aliases: ["hr", "rh", "human resources", "human-resources", "recursos humanos", "people", "pessoas"],
  },
  {
    id: "legal",
    aliases: ["legal", "juridico", "compliance", "conformidade", "legal & compliance", "juridico e conformidade"],
  },
  {
    id: "marketing",
    aliases: ["marketing", "growth"],
  },
  {
    id: "operations",
    aliases: ["operations", "operacoes", "ops"],
  },
  {
    id: "product",
    aliases: ["product", "produto", "product management", "product-management", "gestao de produto", "pm"],
  },
  {
    id: "sales",
    aliases: ["sales", "vendas"],
  },
  {
    id: "small-business",
    aliases: ["small-business", "small business", "smb", "pequenas empresas"],
  },
  {
    id: "research",
    aliases: [
      "research", "pesquisa", "изследвания", "research & health", "pesquisa e saude",
      "изследвания и здраве", "science", "ciencia", "наука", "health", "saude", "здраве",
      "medicine", "medicina", "literature", "literatura",
    ],
  },
  {
    id: "general",
    aliases: ["general", "geral"],
  },
] as const;

export type SkillCategoryId = (typeof SKILL_CATEGORIES)[number]["id"];

export const SKILL_CATEGORY_IDS: readonly SkillCategoryId[] = SKILL_CATEGORIES.map((c) => c.id);

/** Lowercases and strips combining diacritics so search/matching works cleanly across languages. */
export function foldSearchText(value: string): string {
  return value.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase().trim();
}

const BY_ALIAS = new Map<string, (typeof SKILL_CATEGORIES)[number]>();
for (const def of SKILL_CATEGORIES) {
  BY_ALIAS.set(foldSearchText(def.id), def);
  for (const { code } of SUPPORTED_LOCALES) BY_ALIAS.set(foldSearchText(labelsForLocale(code)[`category.${def.id}`]), def);
  for (const alias of def.aliases) BY_ALIAS.set(foldSearchText(alias), def);
}

const ORDER_INDEX = new Map<string, number>(SKILL_CATEGORIES.map((c, idx) => [c.id, idx]));

export function canonicalSkillCategory(raw?: string): SkillCategoryId | undefined {
  if (!raw || !raw.trim()) return undefined;
  return BY_ALIAS.get(foldSearchText(raw))?.id;
}

/**
 * Resolves a skill's canonical `categoryId` and localized display `category` label.
 * Known categories normalize to stable IDs; unknown user-authored categories keep their label
 * under a deterministic `custom:<slug>` ID so they still group cleanly.
 */
export function resolveSkillCategory(
  rawCategory?: string,
  locale?: string,
  localizedOverride?: string,
): { categoryId: string; category: string } {
  const trimmed = rawCategory?.trim() ?? "";
  const override = localizedOverride?.trim() ?? "";
  const matched = canonicalSkillCategory(trimmed) ?? canonicalSkillCategory(override);
  if (matched) {
    return {
      categoryId: matched,
      category: labelsForLocale(locale)[`category.${matched}`],
    };
  }
  const display = override || trimmed;
  if (!display) {
    return { categoryId: "general", category: labelsForLocale(locale)["category.general"] };
  }
  const slug = foldSearchText(trimmed || display)
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
  return {
    categoryId: slug ? `custom:${slug}` : "general",
    category: display,
  };
}

/** Sort rank for category grouping: canonical categories in defined order, custom categories before General. */
export function skillCategoryOrder(categoryId: string): number {
  const idx = ORDER_INDEX.get(categoryId);
  if (idx !== undefined) return idx === SKILL_CATEGORIES.length - 1 ? 1000 : idx;
  return 500;
}
