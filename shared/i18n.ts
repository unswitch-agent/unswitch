// Shared multilingual utilities usable on both the local runtime and the web app.

/** Replaces `{key}` placeholders in a translation string. Unknown placeholders are preserved. */
export function interpolate(template: string, vars?: Record<string, string | number>): string {
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (match, key: string) => (Object.hasOwn(vars, key) ? String(vars[key]) : match));
}
