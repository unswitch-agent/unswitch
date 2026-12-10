export function isPortugueseVoice(voice: string): boolean;
export function numberToPortugueseWords(digits: string, feminine?: boolean): string;
export function normalizePortugueseText(input: string): string;
export function phonemizePortuguese(text: string, synthesizeIpa: (segment: string) => string): string;
export function getPortuguesePhonemizer(): Promise<(text: string) => string>;
