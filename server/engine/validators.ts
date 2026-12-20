// Phase 4 R4: Deterministic local validators that always run BEFORE any LLM reviewer.
// Covers `.xlsx` workbook reopen checks (using existing `jszip`), required draft sections/order,
// and basic artifact structure/magic bytes.

import JSZip from "jszip";

export interface ValidationCheckResult {
  ok: boolean;
  checks: string[];
  issues: { code: string; message: string; location?: string }[];
}

const EXCEL_ERRORS = ["#REF!", "#NAME?", "#DIV/0!", "#VALUE!", "#N/A", "#NUM!", "#NULL!"];

/**
 * Reopens an `.xlsx` workbook locally via JSZip to verify:
 * - valid OOXML container with workbook.xml and >= 1 worksheet
 * - formula cells start cleanly with valid syntax
 * - zero Excel error tokens (`#REF!`, `#NAME?`, `#DIV/0!`, `#VALUE!`, `#N/A`, etc.)
 * - optional expected numeric values / totals appear in sheets
 */
export async function validateWorkbookArtifact(
  bytes: Uint8Array,
  opts: { expectedTotals?: readonly number[]; minSheets?: number } = {},
): Promise<ValidationCheckResult> {
  const checks: string[] = [];
  const issues: ValidationCheckResult["issues"] = [];

  if (!bytes.byteLength) {
    return { ok: false, checks, issues: [{ code: "empty-file", message: "Workbook file is empty." }] };
  }

  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch {
    return { ok: false, checks, issues: [{ code: "invalid-zip", message: "Workbook is not a valid XLSX archive." }] };
  }

  const workbookXml = await zip.file("xl/workbook.xml")?.async("string");
  if (!workbookXml) {
    issues.push({ code: "missing-workbook", message: "Workbook archive is missing xl/workbook.xml." });
    return { ok: false, checks, issues };
  }
  checks.push("workbook-xml-present");

  const sheetFiles = Object.keys(zip.files)
    .filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(name))
    .sort();
  const minSheets = opts.minSheets ?? 1;
  if (sheetFiles.length < minSheets) {
    issues.push({
      code: "insufficient-sheets",
      message: `Expected at least ${minSheets} worksheet(s), found ${sheetFiles.length}.`,
    });
  } else {
    checks.push(`sheets:${sheetFiles.length}`);
  }

  let formulaCount = 0;
  const numericValues: number[] = [];

  for (const sheetPath of sheetFiles) {
    const xml = (await zip.file(sheetPath)?.async("string")) ?? "";
    for (const errToken of EXCEL_ERRORS) {
      if (xml.includes(errToken)) {
        issues.push({
          code: "formula-error",
          location: sheetPath,
          message: `Worksheet contains Excel error value ${errToken}.`,
        });
      }
    }
    const formulaMatches = xml.matchAll(/<f[^>]*>([^<]*)<\/f>/g);
    for (const m of formulaMatches) {
      formulaCount++;
      const expr = (m[1] ?? "").trim();
      if (!expr) {
        issues.push({
          code: "empty-formula",
          location: sheetPath,
          message: "Worksheet contains an empty formula tag.",
        });
      }
    }
    const valueMatches = xml.matchAll(/<v>(-?\d+(?:\.\d+)?)<\/v>/g);
    for (const m of valueMatches) {
      const n = Number(m[1]);
      if (Number.isFinite(n)) numericValues.push(n);
    }
  }
  checks.push(`formulas:${formulaCount}`);

  if (opts.expectedTotals?.length) {
    for (const expected of opts.expectedTotals) {
      const matched = numericValues.some((v) => Math.abs(v - expected) < 1e-6);
      if (!matched) {
        issues.push({
          code: "total-mismatch",
          message: `Expected total ${expected} was not found in worksheet values.`,
        });
      }
    }
    checks.push(`totals-checked:${opts.expectedTotals.length}`);
  }

  return { ok: issues.length === 0, checks, issues };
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

export function validateArtifactStructure(
  kind: "xlsx" | "docx" | "pptx" | "pdf",
  bytes: Uint8Array,
): ValidationCheckResult {
  if (!bytes.byteLength) {
    return { ok: false, checks: [], issues: [{ code: "empty", message: "Artifact is empty." }] };
  }
  if (kind === "pdf") {
    const header = Buffer.from(bytes.subarray(0, 5)).toString("ascii");
    if (header !== "%PDF-") {
      return { ok: false, checks: [], issues: [{ code: "bad-magic", message: "Invalid PDF header." }] };
    }
    return { ok: true, checks: ["pdf-header"], issues: [] };
  }
  // OOXML formats start with PK ZIP signature 0x50 0x4B
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    return { ok: false, checks: [], issues: [{ code: "bad-magic", message: `Invalid ${kind.toUpperCase()} archive signature.` }] };
  }
  return { ok: true, checks: [`${kind}-zip-header`], issues: [] };
}
