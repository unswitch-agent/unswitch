// Frontend i18n runtime: typed translation lookup, interpolation, and React hooks.

import { useCallback, useSyncExternalStore } from "react";
import { BRAND, type Locale } from "@shared/brand";
import type { MessageKey } from "@/locales/en";
import { hasCatalog, loadCatalog, translate } from "@/locales";
import { setApiErrorTranslator } from "./api";

export type { MessageKey };

let readLocale: () => Locale = () => BRAND.defaultLocale;
let subscribeLocale: (listener: () => void) => () => void = () => () => {};

/** Connects active UI locale lookup and subscription without creating a store <-> i18n cycle. */
export function bindLocaleSource(
  getLocale: () => Locale | undefined,
  subscribe: (listener: () => void) => () => void,
): void {
  const listeners = new Set<() => void>();
  let requested: Locale | undefined;
  let active = BRAND.defaultLocale;
  const sync = () => {
    const locale = getLocale() ?? BRAND.defaultLocale;
    if (requested === locale) return;
    requested = locale;
    const publish = (next: Locale) => {
      if (requested !== locale || next === active) return;
      active = next;
      for (const listener of listeners) listener();
    };
    if (hasCatalog(locale)) publish(locale);
    else void loadCatalog(locale).then(() => publish(locale), () => publish(BRAND.defaultLocale));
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
