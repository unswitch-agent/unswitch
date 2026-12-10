// How a custom MCP server's secret is kept: together with where it may go.
//
// A bearer token saved for one address must not be sent to another, and settings saved for one
// command must not be handed to another. So the secret is stored in the same vault entry as its
// destination, in one write, and is only ever used when the destination asked for is the one it
// was saved with. Changing the address or the command without entering the secret again leaves
// nothing to send.
//
// Pure functions used by the broker to bind MCP secrets to their exact destination.

/** The form an address is compared in: parsed and re-serialised, without a fragment. */
export function normalizeMcpUrl(url: string): string {
  const parsed = new URL(url);
  parsed.hash = "";
  return parsed.href;
}

export interface BoundHttpSecret {
  url: string;
  token: string;
}

export interface BoundStdioSecret {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export function encodeHttpSecret(url: string, token: string): string {
  return JSON.stringify({ v: 2, url: normalizeMcpUrl(url), token });
}

/** A saved token and the address it was saved for, or null when the entry carries no address (saved before addresses were recorded). */
export function decodeHttpSecret(raw: string | undefined | null): BoundHttpSecret | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as { v?: unknown; url?: unknown; token?: unknown };
    if (value && value.v === 2 && typeof value.url === "string" && typeof value.token === "string" && value.token) {
      return { url: value.url, token: value.token };
    }
  } catch {
    // A bare token from before addresses were recorded.
  }
  return null;
}

/** Saved settings and the command they were saved for, or null when the entry names no command. */
export function decodeStdioSecret(raw: string | undefined | null): BoundStdioSecret | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as { v?: unknown; command?: unknown; args?: unknown; env?: unknown };
    if (!value || value.v !== 2 || typeof value.command !== "string" || !Array.isArray(value.args) || !value.env || typeof value.env !== "object") return null;
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(value.env as Record<string, unknown>)) if (typeof v === "string") env[k] = v;
    return { command: value.command, args: value.args.filter((a): a is string => typeof a === "string"), env };
  } catch {
    return null;
  }
}

export function sameCommand(a: { command: string; args: string[] }, b: { command: string; args: string[] }): boolean {
  return a.command === b.command && a.args.length === b.args.length && a.args.every((arg, i) => arg === b.args[i]);
}

/** True when `url` is the address the secret was saved for. A malformed address never matches. */
export function sameMcpUrl(saved: string, url: string): boolean {
  try {
    return normalizeMcpUrl(url) === saved;
  } catch {
    return false;
  }
}

export const MCP_ADDRESS_CHANGED = "This server's address is not the one its token was saved for, so the token was not sent. Enter the token again for the new address.";
export const MCP_COMMAND_CHANGED = "This server's command is not the one its saved settings were entered for, so they were not used. Enter them again for the new command.";
