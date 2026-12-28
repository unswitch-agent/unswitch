// Shared request-body validation helpers for API route handlers.

import type { Context } from "hono";
import type { Personality, SetupStep } from "../../shared/types.ts";
import { unwrapUntrustedForDisplay } from "../security/untrusted-text.ts";

export const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** The name the assistant uses for the person. */
export const cleanProfileName = (name: string) => name.replace(/[\u0000-\u001f<>]/g, " ").trim().slice(0, 60);

/** Parses a JSON object request body, returning null if malformed or not a plain object. */
export async function parseJsonObject(c: Context): Promise<Record<string, unknown> | null> {
  const parsed = await parseJsonValue(c);
  if (!parsed.ok || parsed.value === null || typeof parsed.value !== "object" || Array.isArray(parsed.value)) return null;
  return parsed.value as Record<string, unknown>;
}

/** Parses an arbitrary JSON value (object, array, or primitive), returning `{ ok: false }` if invalid JSON. */
export async function parseJsonValue(c: Context): Promise<{ ok: true; value: unknown } | { ok: false }> {
  try {
    return { ok: true, value: await c.req.json() };
  } catch {
    return { ok: false };
  }
}

/** Parses an optional JSON object body: returns `{}` for empty body, or `null` if non-empty and invalid/non-object. */
export async function optionalJsonObject(c: Context): Promise<Record<string, unknown> | null> {
  const text = await c.req.text().catch(() => null);
  if (text === null) return null;
  if (!text.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export const oneOf = <T extends string>(value: unknown, allowed: readonly T[]): T | undefined =>
  allowed.includes(value as T) ? (value as T) : undefined;

const HOST_PATH_RE = /(?:\/(?:Users|home|private|var|tmp|opt|etc|System|Library)\/[^\s'"),;]+|[A-Za-z]:\\[^\s'"),;]+)/;

export function plainError(err: unknown, fallback = "That did not work. Try again."): string {
  if (!(err instanceof Error)) return fallback;
  const errno = err as NodeJS.ErrnoException;
  const code = typeof errno.code === "string" ? errno.code : undefined;
  const hasSyscall = typeof errno.syscall === "string" && errno.syscall.length > 0;
  if ((code && /^E[A-Z0-9_]+$/.test(code)) || hasSyscall) {
    switch (code) {
      case "ENOENT": return "That file or folder could not be found.";
      case "EACCES":
      case "EPERM": return "Permission was denied for that operation.";
      case "ENOSPC": return "There is not enough free disk space to complete that operation.";
      case "EROFS": return "That location is read-only.";
      case "ENOTEMPTY": return "That folder is not empty.";
      case "EBUSY": return "That file or folder is currently in use. Try again shortly.";
      case "EEXIST": return "A file or folder with that name already exists.";
      case "EISDIR": return "Expected a file, not a folder.";
      case "ENOTDIR": return "Part of that path is not a folder.";
      case "ECONNREFUSED":
      case "ECONNRESET":
      case "ETIMEDOUT": return "Could not reach that service. Try again shortly.";
      default: return "That operation could not be completed.";
    }
  }
  const cleaned = (unwrapUntrustedForDisplay(err.message).split(/\r?\n/)[0] ?? "").trim();
  if (!cleaned) return fallback;
  if (/^E[A-Z0-9_]+:\s/.test(cleaned) || HOST_PATH_RE.test(cleaned)) {
    return fallback;
  }
  return cleaned;
}

export const SETUP_STEPS: readonly SetupStep[] = [
  "model",
  "personality",
  "start",
  "memory",
  "notes",
  "email",
  "calendar",
  "cloud",
  "folders",
  "done",
];

export const TONES = ["warm", "neutral", "direct"] as const;
export const VERBOSITIES = ["brief", "balanced", "detailed"] as const;
export const FORMATTINGS = ["minimal", "balanced", "structured"] as const;
export const INITIATIVES = ["ask-first", "balanced", "proactive"] as const;
export const PRESETS = ["balanced", "concise", "warm", "formal", "custom"] as const;

export function personalityFields(
  value: unknown,
): Partial<Pick<Personality, "tone" | "verbosity" | "formatting" | "initiative">> {
  const body = record(value);
  const tone = oneOf(body.tone, TONES);
  const verbosity = oneOf(body.verbosity, VERBOSITIES);
  const formatting = oneOf(body.formatting, FORMATTINGS);
  const initiative = oneOf(body.initiative, INITIATIVES);
  return {
    ...(tone ? { tone } : {}),
    ...(verbosity ? { verbosity } : {}),
    ...(formatting ? { formatting } : {}),
    ...(initiative ? { initiative } : {}),
  };
}
