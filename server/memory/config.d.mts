export declare const EMBEDDING_MODEL: string;
export declare const EMBEDDING_DTYPE: string;
export declare const EMBEDDING_DOWNLOAD_MB: number;
export declare const EMBEDDING_ENGINE: string;
export declare const EMBEDDING_MARKER_FILE: string;

export function isE5Model(model?: string): boolean;
export function formatEmbeddingPassage(text: string, model?: string): string;
export function formatEmbeddingQuery(text: string, model?: string): string;
export function calibrateEmbeddingScore(raw: number, model?: string): number;
