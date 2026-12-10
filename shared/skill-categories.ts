// Canonical skill category registry shared between backend discovery, search, and UI.
// Custom user-defined categories pass through cleanly with stable slug IDs.

import { normalizeLocale } from "./brand.ts";

export const SKILL_CATEGORIES = [
  {
    id: "documents",
    labels: { en: "Documents & Design", "pt-BR": "Documentos e Design" },
    aliases: ["documents", "documentos", "documents & design", "documentos e design", "documents & office", "documentos e office", "office", "files", "arquivos", "design"],
  },
  {
    id: "notes",
    labels: { en: "Notes & Knowledge", "pt-BR": "Notas e Conhecimento" },
    aliases: ["notes", "notas", "knowledge", "conhecimento", "obsidian", "notes & knowledge", "notas e conhecimento"],
  },
  {
    id: "productivity",
    labels: { en: "Productivity & Comms", "pt-BR": "Produtividade e Comunicação" },
    aliases: [
      "productivity", "produtividade", "productivity & comms", "produtividade e comunicacao",
      "email", "e-mail", "mail", "calendar", "calendario", "planning", "planejamento",
      "communication", "comunicacao", "comms", "writing", "escrita",
    ],
  },
  {
    id: "finance",
    labels: { en: "Finance & Accounting", "pt-BR": "Finanças e Contabilidade" },
    aliases: ["finance", "financas", "accounting", "contabilidade", "finance & accounting", "financas e contabilidade"],
  },
  {
    id: "hr",
    labels: { en: "Human Resources", "pt-BR": "Recursos Humanos" },
    aliases: ["hr", "rh", "human resources", "human-resources", "recursos humanos", "people", "pessoas"],
  },
  {
    id: "legal",
    labels: { en: "Legal & Compliance", "pt-BR": "Jurídico e Conformidade" },
    aliases: ["legal", "juridico", "compliance", "conformidade", "legal & compliance", "juridico e conformidade"],
  },
  {
    id: "marketing",
    labels: { en: "Marketing", "pt-BR": "Marketing" },
    aliases: ["marketing", "growth"],
  },
  {
    id: "operations",
    labels: { en: "Operations", "pt-BR": "Operações" },
    aliases: ["operations", "operacoes", "ops"],
  },
  {
    id: "product",
    labels: { en: "Product Management", "pt-BR": "Gestão de Produto" },
    aliases: ["product", "produto", "product management", "product-management", "gestao de produto", "pm"],
  },
  {
    id: "sales",
    labels: { en: "Sales", "pt-BR": "Vendas" },
    aliases: ["sales", "vendas"],
  },
  {
    id: "small-business",
    labels: { en: "Small Business", "pt-BR": "Pequenas Empresas" },
    aliases: ["small-business", "small business", "smb", "pequenas empresas"],
  },
  {
    id: "general",
    labels: { en: "General", "pt-BR": "Geral" },
    aliases: ["general", "geral"],
  },
] as const;

export type SkillCategoryId = (typeof SKILL_CATEGORIES)[number]["id"];

export const SKILL_CATEGORY_IDS: readonly SkillCategoryId[] = SKILL_CATEGORIES.map((c) => c.id);

/** Lowercases and strips combining diacritics so search/matching works cleanly across English and Portuguese. */
export function foldSearchText(value: string): string {
  return value.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase().trim();
}

const BY_ID = new Map<string, (typeof SKILL_CATEGORIES)[number]>(SKILL_CATEGORIES.map((c) => [c.id, c]));
const BY_ALIAS = new Map<string, (typeof SKILL_CATEGORIES)[number]>();
for (const def of SKILL_CATEGORIES) {
  BY_ALIAS.set(foldSearchText(def.id), def);
  for (const label of Object.values(def.labels)) BY_ALIAS.set(foldSearchText(label), def);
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
  const loc = normalizeLocale(locale);
  const trimmed = rawCategory?.trim() ?? "";
  const override = localizedOverride?.trim() ?? "";
  const matched = canonicalSkillCategory(trimmed) ?? canonicalSkillCategory(override);
  if (matched) {
    return {
      categoryId: matched,
      category: BY_ID.get(matched)!.labels[loc],
    };
  }
  const display = override || trimmed;
  if (!display) {
    return { categoryId: "general", category: BY_ID.get("general")!.labels[loc] };
  }
  const slug = foldSearchText(trimmed || display)
    .replace(/[^a-z0-9]+/g, "-")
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
