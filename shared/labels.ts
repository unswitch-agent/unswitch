// The plain labels that approval cards, speech and the interface share, without the larger texts that only the server uses.
import { BRAND, normalizeLocale, SUPPORTED_LOCALES, type Locale } from "./brand.ts";
import { labels as en } from "./locales/labels/en.ts";

type Labels = Record<keyof typeof en, string>;

const loaders = {
  en: async () => en,
  bg: async () => (await import("./locales/labels/bg.ts")).labels,
  fr: async () => (await import("./locales/labels/fr.ts")).labels,
  de: async () => (await import("./locales/labels/de.ts")).labels,
  it: async () => (await import("./locales/labels/it.ts")).labels,
  es: async () => (await import("./locales/labels/es.ts")).labels,
  "pt-BR": async () => (await import("./locales/labels/pt-BR.ts")).labels,
} satisfies Record<Locale, () => Promise<Labels>>;

const loaded: Partial<Record<Locale, Labels>> = {};

export async function loadLabels(locale: Locale): Promise<void> {
  loaded[locale] ??= await loaders[locale]();
}

// The server answers in any language at once, so there every language is ready before this file is.
// The browser loads the labels of the chosen language with its catalog, see src/locales/index.ts.
if (typeof process !== "undefined" && process.versions?.node) {
  await Promise.all(SUPPORTED_LOCALES.map(({ code }) => loadLabels(code)));
}

/** The labels in this language. In the browser they are in English until the language is there. */
export function labelsForLocale(locale?: string | null): Labels {
  return loaded[normalizeLocale(locale)] ?? en;
}

export function labelVariables(locale: Locale) {
  const catalog = labelsForLocale(locale);
  return {
    brand: BRAND.copy[locale].name,
    alwaysInMind: catalog["label.alwaysInMind"],
    askFirst: catalog["label.askFirst"],
    alwaysTrust: catalog["label.alwaysTrust"],
    off: catalog["label.off"],
  };
}
