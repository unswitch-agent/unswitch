// Shared between the runtime and UI. Each language chooses its own cardinal forms.
// "other" is also used for missing categories or a missing/non-numeric count.
export type PluralMessage = Partial<Record<Intl.LDMLPluralRule, string>> & { other: string };
export type Message = string | PluralMessage;
export type Variables = Record<string, string | number>;

const pluralRules = new Map<string, Intl.PluralRules>();

/** Select a form before interpolating. Never reinterpret placeholders in substituted user text. */
export function interpolate(template: Message, vars?: Variables, locale = "en"): string {
  let text: string;
  if (typeof template === "string") {
    text = template;
  } else if (typeof vars?.count === "number" && Number.isFinite(vars.count)) {
    let rules = pluralRules.get(locale);
    if (!rules) {
      rules = new Intl.PluralRules(locale);
      pluralRules.set(locale, rules);
    }
    text = template[rules.select(vars.count)] ?? template.other;
  } else {
    text = template.other;
  }
  if (!vars) return text;
  return text.replace(/\{(\w+)\}/g, (match, key: string) => (Object.hasOwn(vars, key) ? String(vars[key]) : match));
}
