// Loads the words of the Calendar, Inbox and Tasks pages. The same rules as the main catalog, in ../index.ts.
import { SUPPORTED_LOCALES, type Locale } from "../../../shared/brand.ts";
import { type PageWords, pagesEn } from "./en.ts";

const loaders = {
  en: async () => pagesEn,
  bg: async () => (await import("./bg.ts")).pagesBg,
  fr: async () => (await import("./fr.ts")).pagesFr,
  de: async () => (await import("./de.ts")).pagesDe,
  it: async () => (await import("./it.ts")).pagesIt,
  es: async () => (await import("./es.ts")).pagesEs,
  "pt-BR": async () => (await import("./pt-BR.ts")).pagesPtBR,
} satisfies Record<Locale, () => Promise<PageWords>>;

const catalogs: Partial<Record<Locale, PageWords>> = { en: pagesEn };
const pending = new Map<Locale, Promise<PageWords>>();

export const pageWords = (locale: Locale): PageWords | undefined => catalogs[locale];

/** The same promise until it is done, so a page can wait for it. Without a connection the page is in English. */
export function loadPageWords(locale: Locale): Promise<PageWords> {
  let loading = pending.get(locale);
  if (!loading) {
    loading = loaders[locale]().then(words => (catalogs[locale] = words), () => pagesEn);
    pending.set(locale, loading);
  }
  return loading;
}

// The audit and server rendering need every language at once.
if (typeof process !== "undefined" && process.versions?.node) await Promise.all(SUPPORTED_LOCALES.map(({ code }) => loadPageWords(code)));
