// Every message of the server, in every language. The browser takes what it needs from labels.ts, which is much smaller.
import { normalizeLocale, type Locale } from "./brand.ts";
import { interpolate, type Message, type Variables } from "./i18n.ts";
import { labelVariables } from "./labels.ts";
import { en } from "./locales/en.ts";
import { bg } from "./locales/bg.ts";
import { fr } from "./locales/fr.ts";
import { de } from "./locales/de.ts";
import { it } from "./locales/it.ts";
import { es } from "./locales/es.ts";
import { ptBR } from "./locales/pt-BR.ts";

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
