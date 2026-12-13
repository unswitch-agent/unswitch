// Pure catalog registry for the UI, locale audit and tests. No store or React dependency.
import { BRAND, SUPPORTED_LOCALES, type Locale } from "../../shared/brand.ts";
import { interpolate, type Variables } from "../../shared/i18n.ts";
import { labelVariables } from "../../shared/messages.ts";
import { en, type MessageKey, type Messages } from "./en.ts";

const loaders = {
  en: async () => en,
  bg: async () => (await import("./bg.ts")).bg,
  "pt-BR": async () => (await import("./pt-BR.ts")).ptBR,
} satisfies Record<Locale, () => Promise<Messages>>;

const catalogs: Partial<Record<Locale, Messages>> = { en };
const pending = new Map<Locale, Promise<void>>();

export function hasCatalog(locale: Locale): boolean {
  return Object.hasOwn(catalogs, locale);
}

export async function loadCatalog(locale: Locale): Promise<void> {
  if (hasCatalog(locale)) return;
  let loading = pending.get(locale);
  if (!loading) {
    loading = loaders[locale]().then(catalog => {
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

export function uiCatalog(locale: Locale): Messages {
  return catalogs[locale] ?? en;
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
  return interpolate(uiCatalog(active)[key] ?? en[key], { ...uiLabels(active), ...vars }, active);
}
