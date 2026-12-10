export const PUNCTUATION: RegExp;
export function splitPunctuation(token: string): Array<{ text: string; punct: boolean }>;
