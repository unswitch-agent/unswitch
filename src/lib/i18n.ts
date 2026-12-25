// Frontend i18n runtime: typed translation lookup, interpolation, and React hooks.

import { useCallback, useSyncExternalStore } from "react";
import { BRAND, type Locale } from "@shared/brand";
import type { MessageKey } from "@/locales/en";
import { hasCatalog, loadCatalog, translate } from "@/locales";
import { setApiErrorTranslator } from "./api";

export type { MessageKey };

let readLocale: () => Locale = () => BRAND.defaultLocale;
let subscribeLocale: (listener: () => void) => () => void = () => () => {};
let requested: Locale = BRAND.defaultLocale;

/** Every text in the chosen language, or in English when that can't be loaded. Pages that load later wait for it. */
export const wordsReady = (): Promise<void> => loadCatalog(requested).catch(err => {
  if (requested === BRAND.defaultLocale) throw err;
  return loadCatalog(BRAND.defaultLocale);
});

/** Connects active UI locale lookup and subscription without creating a store <-> i18n cycle. */
export function bindLocaleSource(
  getLocale: () => Locale | undefined,
  subscribe: (listener: () => void) => () => void,
): void {
  const listeners = new Set<() => void>();
  let seen: Locale | undefined;
  let active = BRAND.defaultLocale;
  const sync = () => {
    const locale = getLocale() ?? BRAND.defaultLocale;
    if (seen === locale) return;
    seen = requested = locale;
    const publish = (next: Locale) => {
      if (seen !== locale || next === active) return;
      active = next;
      for (const listener of listeners) listener();
    };
    if (hasCatalog(locale)) publish(locale);
    else void wordsReady().then(() => publish(hasCatalog(locale) ? locale : BRAND.defaultLocale), () => publish(BRAND.defaultLocale));
  };
  readLocale = () => active;
  subscribeLocale = listener => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  subscribe(sync);
  sync();
}

/** Translates a key for the given (or active store) locale, automatically injecting `{brand}`. */
export function t(key: MessageKey, vars?: Record<string, string | number>, locale?: Locale): string {
  return translate(locale ?? readLocale(), key, vars);
}

/** Returns the active locale from store. */
export function useLocale(): Locale {
  return useSyncExternalStore(
    (listener) => subscribeLocale(listener),
    () => readLocale(),
    () => readLocale(),
  );
}

/** React hook returning a locale-reactive translator function `t(key, vars?)`. */
export function useT(): (key: MessageKey, vars?: Record<string, string | number>) => string {
  const locale = useLocale();
  return useCallback((key: MessageKey, vars?: Record<string, string | number>) => t(key, vars, locale), [locale]);
}

setApiErrorTranslator((key) => t(`errors.${key}`));
