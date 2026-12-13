import { interpolate, type Message, type Variables } from "../shared/i18n.ts";

const categories = new Set(["zero", "one", "two", "few", "many", "other"]);

function placeholders(text: string, omitCount = false): string[] {
  const names = [...text.matchAll(/\{(\w+)\}/g)].map(m => m[1]);
  return [...new Set(names)].filter(name => !omitCount || name !== "count").sort();
}

/** Audit every form, including language-specific categories that English does not use. */
export function auditCatalog(
  base: Record<string, Message>,
  catalog: Record<string, Message>,
  labels: Variables,
  maxChars?: number,
): string[] {
  const issues: string[] = [];
  for (const key of Object.keys(catalog)) {
    if (!Object.hasOwn(base, key)) issues.push(`${key}: extra key`);
  }
  for (const [key, source] of Object.entries(base)) {
    if (!Object.hasOwn(catalog, key)) {
      issues.push(`${key}: missing key`);
      continue;
    }
    const value = catalog[key];
    const plural = typeof value !== "string";
    if (plural && (!value || typeof value !== "object" || Array.isArray(value) || !Object.hasOwn(value, "other"))) {
      issues.push(`${key}: expected a string or plural forms with “other”`);
      continue;
    }
    if (!plural && typeof source !== "string") issues.push(`${key}: missing plural forms`);
    if (plural && typeof source === "string" && !source.includes("{count}")) issues.push(`${key}: no count for plural selection`);
    for (const [form, text] of Object.entries(plural ? value : { other: value })) {
      const path = plural ? `${key}.${form}` : key;
      if (!categories.has(form)) issues.push(`${path}: unknown plural category`);
      if (typeof text !== "string" || !text.trim()) {
        issues.push(`${path}: empty or invalid translation`);
        continue;
      }
      // Some singulars omit the number ("Move to project"). Other variables must always survive.
      const reference = typeof source === "string" ? source : source.other;
      if (typeof reference !== "string") continue;
      const expected = placeholders(reference, form !== "other");
      const actual = placeholders(text, form !== "other");
      if (expected.join() !== actual.join()) {
        issues.push(`${path}: placeholder mismatch (expected [${expected}], got [${actual}])`);
      }
      const length = Math.max(text.length, interpolate(text, labels).length);
      if (maxChars && length > maxChars) issues.push(`${path}: exceeds ${maxChars} characters (${length})`);
    }
  }
  return issues;
}
