// Phase 3 A3: Pure local note diffing (zero model calls) and self-origin write tracker
// so assistant/Today edits never cause feedback loops in note-changed triggers.

import { createHash } from "node:crypto";

export interface LocalNoteDiff {
  changedChars: number;
  addedLines: string[];
  removedLines: string[];
  summary: string;
  markdown: string;
}

export function digestNoteContent(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

/** Deterministic local line-by-line diff — zero network or model calls. */
export function computeLocalNoteDiff(before: string, after: string): LocalNoteDiff {
  const beforeLines = before.split(/\r?\n/);
  const afterLines = after.split(/\r?\n/);
  const beforeCounts = new Map<string, number>();
  const afterCounts = new Map<string, number>();
  for (const line of beforeLines) beforeCounts.set(line, (beforeCounts.get(line) ?? 0) + 1);
  for (const line of afterLines) afterCounts.set(line, (afterCounts.get(line) ?? 0) + 1);

  const addedLines: string[] = [];
  for (const [line, count] of afterCounts) {
    const prev = beforeCounts.get(line) ?? 0;
    for (let i = 0; i < count - prev; i++) {
      if (line.trim()) addedLines.push(line);
    }
  }
  const removedLines: string[] = [];
  for (const [line, count] of beforeCounts) {
    const next = afterCounts.get(line) ?? 0;
    for (let i = 0; i < count - next; i++) {
      if (line.trim()) removedLines.push(line);
    }
  }

  const changedChars =
    addedLines.reduce((sum, l) => sum + l.length, 0) +
    removedLines.reduce((sum, l) => sum + l.length, 0) +
    (addedLines.length === 0 && removedLines.length === 0 && before !== after
      ? Math.abs(after.length - before.length) || 1
      : 0);

  const summary =
    addedLines.length === 0 && removedLines.length === 0
      ? "Minor formatting update."
      : `${addedLines.length} line(s) added, ${removedLines.length} line(s) removed (${changedChars} chars changed).`;

  const mdLines = [
    "### Private change summary",
    summary,
  ];
  if (addedLines.length) {
    mdLines.push("", "**Added**", ...addedLines.slice(0, 20).map((l) => `- + ${l.slice(0, 240)}`));
  }
  if (removedLines.length) {
    mdLines.push("", "**Removed**", ...removedLines.slice(0, 20).map((l) => `- - ${l.slice(0, 240)}`));
  }

  return {
    changedChars,
    addedLines,
    removedLines,
    summary,
    markdown: mdLines.join("\n"),
  };
}

// Ephemeral ring-map of recent assistant/self writes so triggers ignore self-generated edits.
const SELF_WRITE_TTL_MS = 5 * 60_000;
const selfWrites = new Map<string, number>();

function selfKey(userId: string, notePath: string, digest: string): string {
  return `${userId}\0${notePath}\0${digest}`;
}

export function recordSelfNoteWrite(userId: string, notePath: string, content: string, now = Date.now()): void {
  const key = selfKey(userId, notePath, digestNoteContent(content));
  selfWrites.set(key, now + SELF_WRITE_TTL_MS);
  if (selfWrites.size > 256) {
    for (const [k, exp] of selfWrites) {
      if (exp <= now) selfWrites.delete(k);
    }
  }
}

export function consumeSelfNoteWrite(userId: string, notePath: string, digest: string, now = Date.now()): boolean {
  const key = selfKey(userId, notePath, digest);
  const exp = selfWrites.get(key);
  if (exp === undefined) return false;
  selfWrites.delete(key);
  return exp > now;
}
