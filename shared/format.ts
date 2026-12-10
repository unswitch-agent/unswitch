// Pure formatting helpers shared by the server and web app.

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

export function formatAccountLabel(account: { label: string; alias?: string }): string {
  return account.alias && account.alias.toLowerCase() !== account.label.toLowerCase()
    ? `${account.alias} (${account.label})`
    : account.label;
}

export function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const minutes = Math.floor(total / 60);
  return minutes ? `${minutes} min ${String(total % 60).padStart(2, "0")} s` : `${total} s`;
}

/** Escapes HTML/XML special characters for safe interpolation into markup or SVG text. */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Strips invisible whitespace/newlines, surrounding quotes, and optional header prefixes from pasted API keys or tokens. */
export function normalizeCredential(raw: string, headerPrefixRe?: RegExp): string {
  let cleaned = raw.replace(/[\u200B-\u200D\uFEFF\r\n]/g, "").trim();
  const stripQuotes = (s: string) =>
    (s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")) ? s.slice(1, -1).trim() : s;
  cleaned = stripQuotes(cleaned);
  if (headerPrefixRe) cleaned = cleaned.replace(headerPrefixRe, "").trim();
  return stripQuotes(cleaned);
}

/** Normalizes an optional user-chosen account alias to a trimmed non-empty string capped at 40 characters. */
export function cleanAlias(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed ? trimmed.slice(0, 40) : undefined;
}

const OTHER_APP_ACRONYMS = new Set([
  "mcp",
  "aws",
  "s3",
  "ec2",
  "ai",
  "api",
  "bi",
  "crm",
  "erp",
  "gcp",
  "hr",
  "id",
  "io",
  "it",
  "llm",
  "oauth",
  "pdf",
  "sdk",
  "sms",
  "sql",
  "ssh",
  "sso",
  "ui",
  "url",
  "ux",
]);

function formatOtherAppWord(word: string): string {
  if (!word) return "";
  const lower = word.toLowerCase();
  if (OTHER_APP_ACRONYMS.has(lower)) return lower.toUpperCase();
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

/** Formats a Composio toolkit slug or raw label (e.g. `mercury_mcp`, `aws_s3`, `Monday.com`) into a clean UI display name. */
export function formatOtherAppName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const isSlugLike =
    trimmed.includes("_") ||
    /^[a-z0-9][a-z0-9-]*$/.test(trimmed) ||
    /^[A-Z0-9][A-Z0-9-]*$/.test(trimmed);
  if (isSlugLike) {
    return trimmed
      .split(/[_-]+/)
      .filter(Boolean)
      .map((part) => formatOtherAppWord(part))
      .join(" ");
  }
  const normalized = trimmed.replace(/\s+/g, " ").replace(/\bmcp\b/gi, "MCP");
  return /[A-Z]/.test(normalized) ? normalized : normalized.charAt(0).toUpperCase() + normalized.slice(1);
}

/** Returns the display name for a saved or discovered Other app, cleaning legacy underscore/lowercase labels. */
export function displayOtherAppName(app: { id: string; name?: string | null }): string {
  const candidate = typeof app.name === "string" ? app.name.trim() : "";
  if (candidate) return formatOtherAppName(candidate);
  return formatOtherAppName(app.id);
}

