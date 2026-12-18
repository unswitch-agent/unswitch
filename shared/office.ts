import type { Artifact } from "./types.ts";
import { downloadName } from "./connector-files.ts";

export const OFFICE_MIME = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pdf: "application/pdf",
} as const;
export type OfficeFormat = keyof typeof OFFICE_MIME;
export const SPREADSHEET_FORMATS = ["date", "percent", "number", "usd"] as const;
export type OfficeSource = Pick<Artifact, "kind" | "title" | "markdown" | "rows" | "columns" | "slides" | "presentation"> & {
  formulas?: { range: string; formula: string }[];
  formats?: { column: string; format: typeof SPREADSHEET_FORMATS[number] }[];
};
export function officeFormat(a: Pick<Artifact, "kind" | "file">): OfficeFormat | undefined {
  // Form copies are binary downloads with no Markdown preview or alternate export.
  if (a.kind === "file" && a.file?.pdfForm && a.file.mime === OFFICE_MIME.pdf) return "pdf";
  if (a.kind === "presentation") return "pptx";
  if (a.kind === "spreadsheet") return "xlsx";
  if (a.kind === "document") return a.file?.mime === OFFICE_MIME.pdf ? "pdf" : "docx";
}
export function officeName(title: string, format: OfficeFormat | "md" | "csv"): string {
  const stem = downloadName(title.replace(/\.(docx|pptx|xlsx|pdf|md|csv)$/i, ""));
  return Array.from(stem).slice(0, 174).join("") + "." + format;
}
