import { use, useCallback } from "react";
import { interpolate } from "@shared/i18n";
import { uiLabels } from "@/locales";
import { type PageKey } from "@/locales/pages/en";
import { loadPageWords, pageWords } from "@/locales/pages";
import { useLocale } from "@/lib/i18n";

export type PageT = (key: PageKey, vars?: Record<string, string | number>) => string;

/** Words of the Calendar, Inbox and Tasks pages in the app's language. */
export function usePageT(): PageT {
  const locale = useLocale();
  const words = pageWords(locale) ?? use(loadPageWords(locale));
  return useCallback((key, vars) => interpolate(words[key], { ...uiLabels(locale), ...vars }, locale), [words, locale]);
}
