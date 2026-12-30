import type { WrittenOutLanguage } from "./written-out.mjs";

export function modelText(text: string): string;
export function speechPieces(text: string, language: WrittenOutLanguage): string[];
