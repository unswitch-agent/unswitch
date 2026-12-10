// Locale-aware date, time, greeting, chat grouping, and file size formatting.

import type { Locale } from "@shared/brand";
import { formatBytes } from "@shared/format";
import type { Chat } from "@shared/types";
import { t } from "./i18n";
import { useApp } from "./store";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const activeLocale = (locale?: Locale): Locale => locale ?? useApp.getState().settings.locale;

export function relativeTime(ts: number | undefined, locale?: Locale): string {
  const loc = activeLocale(locale);
  if (!ts) return t("time.never", undefined, loc);
  const diff = Date.now() - ts;
  if (diff < MIN) return t("time.justNow", undefined, loc);
  if (diff < HOUR) return t("time.minutesAgo", { count: Math.floor(diff / MIN) }, loc);
  if (diff < DAY) return t("time.hoursAgo", { count: Math.floor(diff / HOUR) }, loc);
  if (diff < 2 * DAY) return t("time.yesterday", undefined, loc);
  if (diff < 7 * DAY) return t("time.daysAgo", { count: Math.floor(diff / DAY) }, loc);
  return new Date(ts).toLocaleDateString(loc, { month: "short", day: "numeric" });
}

/** Formats a relative timestamp naturally mid-sentence ("3 h ago", "yesterday", or "on Nov 12"). */
export function relativeTimeMidSentence(ts: number | undefined, locale?: Locale): string {
  const loc = activeLocale(locale);
  if (!ts) return t("time.never", undefined, loc).toLowerCase();
  const diff = Date.now() - ts;
  if (diff >= 7 * DAY) {
    const formatted = new Date(ts).toLocaleDateString(loc, { month: "short", day: "numeric" });
    return t("time.onDate", { date: formatted }, loc);
  }
  return relativeTime(ts, loc).toLowerCase();
}

export function shortDate(ts: number, locale?: Locale): string {
  return new Date(ts).toLocaleDateString(activeLocale(locale), { month: "short", day: "numeric", year: "numeric" });
}

export const fileSize = formatBytes;

export function greeting(name: string, locale?: Locale): string {
  const loc = activeLocale(locale);
  const h = new Date().getHours();
  const key = h < 5 ? "greeting.evening" : h < 12 ? "greeting.morning" : h < 18 ? "greeting.afternoon" : "greeting.evening";
  const part = t(key, undefined, loc);
  return name ? t("greeting.withName", { greeting: part, name }, loc) : part;
}

export function sortChats(chats: Chat[]): Chat[] {
  return [...chats].sort((a, b) => b.updatedAt - a.updatedAt);
}

export const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
export const modKey = isMac ? "⌘" : "Ctrl";
