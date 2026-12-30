// Pure catalog registry for the UI, locale audit and tests. No store or React dependency.
import { BRAND, SUPPORTED_LOCALES, type Locale } from "../../shared/brand.ts";
import { interpolate, type Variables } from "../../shared/i18n.ts";
import { labelVariables, loadLabels } from "../../shared/labels.ts";
import type { MessageKey, Messages } from "./en.ts";
import { startup } from "./en/startup.ts";

const loaders = {
  en: async () => ({ ...startup, ...(await import("./en/later.ts")).later }),
  bg: async () => (await import("./bg.ts")).bg,
  fr: async () => (await import("./fr.ts")).fr,
  de: async () => (await import("./de.ts")).de,
  it: async () => (await import("./it.ts")).it,
  es: async () => (await import("./es.ts")).es,
  "pt-BR": async () => (await import("./pt-BR.ts")).ptBR,
} satisfies Record<Locale, () => Promise<Messages>>;

const catalogs: Partial<Record<Locale, Messages>> = {};
const pending = new Map<Locale, Promise<void>>();

export function hasCatalog(locale: Locale): boolean {
  return Object.hasOwn(catalogs, locale);
}

export async function loadCatalog(locale: Locale): Promise<void> {
  if (hasCatalog(locale)) return;
  let loading = pending.get(locale);
  if (!loading) {
    loading = Promise.all([loaders[locale](), loadLabels(locale)]).then(([catalog]) => {
      catalogs[locale] = catalog;
    }).finally(() => pending.delete(locale));
    pending.set(locale, loading);
  }
  await loading;
}

// Node consumers (including the standalone audit and server rendering) need synchronous access
// to every catalog. In the browser only the selected language is loaded alongside English.
if (typeof process !== "undefined" && process.versions?.node) {
  await Promise.all(SUPPORTED_LOCALES.map(({ code }) => loadCatalog(code)));
}

/** Every text in this language. Until its file is here, only what the first screen needs, in English. */
export function uiCatalog(locale: Locale): Partial<Messages> & typeof startup | Messages {
  return catalogs[locale] ?? startup;
}

export function uiLabels(locale: Locale) {
  const catalog = uiCatalog(locale);
  return {
    ...labelVariables(locale),
    onlyRelevant: catalog["memory.row.onlyRelevant"],
    alwaysKeep: catalog["memory.row.alwaysKeep"],
  };
}

export function translate(locale: Locale, key: MessageKey, vars?: Variables): string {
  const active = hasCatalog(locale) ? locale : BRAND.defaultLocale;
  const catalog: Partial<Messages> = uiCatalog(active);
  return interpolate(catalog[key] ?? "", { ...uiLabels(active), ...vars }, active);
}
