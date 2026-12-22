import type { PdfExtractionResult, PdfExtractOptions } from "./pdf.ts";
export function extractPdfTextFromBytes(bytes: Uint8Array, opts?: PdfExtractOptions): Promise<PdfExtractionResult>;
