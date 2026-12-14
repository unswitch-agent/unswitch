import type { ReadPolicy } from "./types/connections.ts";

/** Public Telegram connection metadata. The credential never leaves the broker after setup. */
export interface TelegramAccount {
  username: string;
  owner: number;
}
export interface TelegramStatus {
  account?: TelegramAccount;
  reads: boolean;
  readVersion?: string;
  readPolicy: ReadPolicy;
  problem?: "poll" | "delivery";
}
export interface TelegramSetup {
  attempt: string;
  username: string;
  start: string;
}
export interface TelegramEnrollment extends TelegramAccount {
  enrollment: string;
}
export interface TelegramPost {
  chatId: number;
  messageId: number;
  title: string;
  date: number;
  text: string;
}
export interface TelegramBatch {
  prompts: { ticket: string; text: string; date: number }[];
  /** Edits/deletions evict old text. A changed business link clears its private data. */
  removals?: TelegramRemoval[];
  posts: TelegramPost[];
}

export interface TelegramRemoval { chatId?: number; messageIds?: number[] }
export function matchesRemoval(post: TelegramPost, removal: TelegramRemoval) {
  if (removal.chatId === undefined) return post.chatId > 0;
  return post.chatId === removal.chatId && (!removal.messageIds || removal.messageIds.includes(post.messageId));
}
