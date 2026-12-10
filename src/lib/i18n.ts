// Frontend i18n runtime: typed translation lookup, interpolation, and React hooks.

import { useCallback, useSyncExternalStore } from "react";
import { BRAND, brandCopy, type Locale } from "@shared/brand";
import { interpolate } from "@shared/i18n";
import { en, type MessageKey, type Messages } from "@/locales/en";
import { ptBR } from "@/locales/pt-BR";
import { setApiErrorTranslator } from "./api";

export type { MessageKey };

export const CATALOGS: Record<Locale, Messages> = {
  en,
  "pt-BR": ptBR,
};

let readLocale: () => Locale = () => BRAND.defaultLocale;
let subscribeLocale: (listener: () => void) => () => void = () => () => {};

/** Connects active UI locale lookup and subscription without creating a store <-> i18n cycle. */
export function bindLocaleSource(
  getLocale: () => Locale | undefined,
  subscribe: (listener: () => void) => () => void,
): void {
  readLocale = () => getLocale() ?? BRAND.defaultLocale;
  subscribeLocale = subscribe;
}

/** Translates a key for the given (or active store) locale, automatically injecting `{brand}`. */
export function t(key: MessageKey, vars?: Record<string, string | number>, locale?: Locale): string {
  const active = locale ?? readLocale();
  const template = CATALOGS[active]?.[key] ?? en[key];
  const merged = { brand: brandCopy(active).name, ...vars };
  return interpolate(template, merged);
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
