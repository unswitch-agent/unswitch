// Runtime messages live in shared/ so approval cards, speech and UI labels use the same copy.
import { BRAND, normalizeLocale, type Locale } from "./brand.ts";
import { interpolate, type Message, type Variables } from "./i18n.ts";
import { en, labels as enLabels } from "./locales/en.ts";
import { bg, labels as bgLabels } from "./locales/bg.ts";
import { fr, labels as frLabels } from "./locales/fr.ts";
import { de, labels as deLabels } from "./locales/de.ts";
import { it, labels as itLabels } from "./locales/it.ts";
import { es, labels as esLabels } from "./locales/es.ts";
import { ptBR, labels as ptBRLabels } from "./locales/pt-BR.ts";

export type RuntimeMessageKey = keyof typeof en;
export type RuntimeMessage = [key: RuntimeMessageKey, vars?: Variables];
export const RUNTIME_CATALOGS = {
  en,
  "pt-BR": ptBR,
  bg,
  fr,
  de,
  it,
  es,
} satisfies Record<Locale, Record<RuntimeMessageKey, Message>>;

// Keep the server-only catalog out of the initial web bundle.
const LABELS = {
  en: enLabels,
  "pt-BR": ptBRLabels,
  bg: bgLabels,
  fr: frLabels,
  de: deLabels,
  it: itLabels,
  es: esLabels,
} satisfies Record<Locale, Record<keyof typeof enLabels, string>>;

export function labelsForLocale(locale?: string | null) {
  return LABELS[normalizeLocale(locale)];
}

export function labelVariables(locale: Locale) {
  const catalog = LABELS[locale];
  return {
    brand: BRAND.copy[locale].name,
    alwaysInMind: catalog["label.alwaysInMind"],
    askFirst: catalog["label.askFirst"],
    alwaysTrust: catalog["label.alwaysTrust"],
    off: catalog["label.off"],
  };
}

export function translator(locale?: string | null) {
  const active = normalizeLocale(locale);
  const catalog = RUNTIME_CATALOGS[active];
  const labels = labelVariables(active);
  return (key: RuntimeMessageKey, vars?: Variables): string =>
    interpolate(catalog[key] ?? en[key], { ...labels, ...vars }, active);
}

export function message(locale: string | null | undefined, key: RuntimeMessageKey, vars?: Variables): string {
  return translator(locale)(key, vars);
}
