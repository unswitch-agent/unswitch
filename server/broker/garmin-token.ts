// Pure Garmin Personal API JWT token-response parser owned by the outside Vault Broker (`F157`).
// Keeps plugin-tree code out of the broker's trusted import graph.

const FALLBACK_TOKEN_TTL_MS = 23 * 60 * 60 * 1000;

function parseJwtExpiry(token: string): number | undefined {
  const parts = token.split(".");
  if (parts.length !== 3) return undefined;
  try {
    const b64 = (parts[1] ?? "").replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const payload = JSON.parse(Buffer.from(padded, "base64").toString("utf8")) as Record<string, unknown>;
    if (typeof payload.exp === "number" && Number.isFinite(payload.exp) && payload.exp > 1_000_000_000) {
      return payload.exp * 1000;
    }
  } catch {
    // Non-JWT or malformed payload; fall back to default TTL.
  }
  return undefined;
}

export function parseTokenResponseBody(rawBody: string): { token: string; expiresAt: number } | null {
  const trimmed = rawBody.trim();
  if (!trimmed) return null;

  // Garmin's Personal API token endpoint normally returns a raw JWT string as plain text,
  // but also handle JSON-wrapped responses defensively.
  if (trimmed.startsWith("{")) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      const candidate = [obj.token, obj.access_token, obj.accessToken, obj.jwt].find(
        (v): v is string => typeof v === "string" && v.trim().length > 0,
      );
      if (!candidate) return null;
      const token = candidate.trim();
      const expiresIn =
        typeof obj.expires_in === "number"
          ? obj.expires_in
          : typeof obj.expiresIn === "number"
            ? obj.expiresIn
            : undefined;
      const expiresAt =
        parseJwtExpiry(token) ??
        (expiresIn && expiresIn > 60 ? Date.now() + expiresIn * 1000 : Date.now() + FALLBACK_TOKEN_TTL_MS);
      return { token, expiresAt };
    } catch {
      return null;
    }
  }

  // Strip optional JSON string quotes if the server returned `"eyJ..."`.
  const unwrapped = trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed.slice(1, -1).trim() : trimmed;
  if (!unwrapped || /\s/.test(unwrapped) || unwrapped.startsWith("<")) return null;
  const expiresAt = parseJwtExpiry(unwrapped) ?? Date.now() + FALLBACK_TOKEN_TTL_MS;
  return { token: unwrapped, expiresAt };
}
