// Phase 4 R4: Deterministic local check of required draft sections and their order.
import { createHash } from "node:crypto";
import { weeklyDraft, weeklySections } from "../../shared/weekly-draft.ts";
import type { UserState } from "../store/db.ts";

export interface ValidationCheckResult {
  ok: boolean;
  checks: string[];
  issues: { code: string; message: string; location?: string }[];
}

/** Verifies required Markdown headings/sections exist in exact order and are non-empty. */
export function validateDraftSections(
  markdown: string,
  requiredSections: readonly string[],
): ValidationCheckResult {
  const checks: string[] = [];
  const issues: ValidationCheckResult["issues"] = [];
  const text = markdown.trim();
  if (!text) {
    return { ok: false, checks, issues: [{ code: "empty-draft", message: "Draft content is empty." }] };
  }

  const headings: { title: string; index: number; bodyEnd: number }[] = [];
  const headingRe = /^#{1,4}\s+(.+)$/gm;
  const matches = [...text.matchAll(headingRe)];
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i]!;
    const start = (m.index ?? 0) + m[0].length;
    const end = matches[i + 1]?.index ?? text.length;
    headings.push({
      title: (m[1] ?? "").trim().toLowerCase(),
      index: m.index ?? 0,
      bodyEnd: end,
    });
    if (!text.slice(start, end).trim()) {
      issues.push({
        code: "empty-section",
        location: (m[1] ?? "").trim(),
        message: `Section "${(m[1] ?? "").trim()}" has no content.`,
      });
    }
  }

  let lastPos = -1;
  for (const req of requiredSections) {
    const needle = req.trim().toLowerCase();
    const found = headings.find((h) => h.title.includes(needle));
    if (!found) {
      issues.push({
        code: "missing-section",
        location: req,
        message: `Required section "${req}" is missing.`,
      });
      continue;
    }
    if (found.index < lastPos) {
      issues.push({
        code: "wrong-section-order",
        location: req,
        message: `Section "${req}" appears out of required order.`,
      });
    } else {
      lastPos = found.index;
      checks.push(`section:${req}`);
    }
  }

  return { ok: issues.length === 0, checks, issues };
}

/** A finished weekly draft in exactly these words, or nothing when a section is missing or empty. */
export function checkedDraftDigest(state: UserState, chatId: string, messageId?: string): string | undefined {
  const text = weeklyDraft(state.messages[chatId]?.find(message => message.id === messageId && message.chatId === chatId));
  if (!text || !validateDraftSections(text, weeklySections).ok) return;
  return createHash("sha256").update(JSON.stringify([chatId, messageId, text])).digest("hex");
}
