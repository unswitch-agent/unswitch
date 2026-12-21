import type { Artifact } from "../types.ts";

export function presentationToMarkdown(
  artifact: Pick<Artifact, "title" | "slides" | "presentation">,
): string;

export function isNumericCell(value: string): boolean;
