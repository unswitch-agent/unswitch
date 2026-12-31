// What someone picked elsewhere on this computer and sent here: files and folders, selected text, links, or a part of the
// screen. The launcher hands it to the vault process, which checks it and gives out an ID that works once. See
// server/broker/handed-files.ts.

/** As many as a chat can hold. */
export const MAX_HANDED = 64;
/** What a chat can hold together. */
export const MAX_HANDED_BYTES = 256 * 1024 ** 2;
/** How many of those that were too many are named. */
export const MAX_LEFT_NAMED = 20;
/** For the whole message, before anything in it is known. */
export const MAX_HANDED_REQUEST_BYTES = 256 * 1024;
/** Selected text beyond this is cut, by the launcher and again here. Even when every letter is escaped twice, it fits in a message. */
export const MAX_HANDED_TEXT_BYTES = 48 * 1024;
export const MAX_HANDED_LINKS = 20;
export const MAX_HANDED_LINK = 2_000;

export const isHandedId = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{32}$/.test(value);

/**
 * Why something was left out: a private location, not there (anymore), over the size limit for one file, more than one chat
 * takes, a folder that can't be shared, or something that is neither a file nor a folder.
 */
export const LEFT_OUT = ["private", "missing", "large", "many", "folder", "kind"] as const;
export type LeftOut = typeof LEFT_OUT[number];

/** Selected text and a part of the screen have no name of their own, so the window gives them one in the person's language. */
export interface HandedFile { index: number; name: string; bytes: number; from?: "selection" | "screen" }
/** A folder is never copied. `shared` says whether the assistant can already open it. */
export interface HandedFolder { name: string; path: string; shared: boolean }

export interface Handed {
  files: HandedFile[];
  folders: HandedFolder[];
  left: { name: string; why: LeftOut }[];
  /** Further ones that were too many as well, without their names. */
  more?: number;
  /** Addresses of web pages. */
  links?: string[];
  /** The selected text was longer than what goes along. */
  cut?: true;
  /** The skill to start with them. Without one they wait in a new message. */
  skill?: string;
  /** Show the list of skills next to them. */
  choose?: true;
}

/** The addresses of web pages among these, each once. Anything else, such as a script or a sign-in inside the address, is dropped. */
export function webLinks(values: readonly unknown[]): string[] {
  const links = new Set<string>();
  for (const value of values) {
    if (typeof value !== "string" || value.length > MAX_HANDED_LINK || !URL.canParse(value.trim())) continue;
    const url = new URL(value.trim());
    if ((url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password && url.href.length <= MAX_HANDED_LINK) links.add(url.href);
  }
  return [...links].slice(0, MAX_HANDED_LINKS);
}

/** Text without characters that nobody can see, cut at a whole letter. */
export function handedText(value: unknown): { text: string; cut: boolean } | undefined {
  if (typeof value !== "string") return;
  const clean = value.replace(/\r\n?/g, "\n").replace(/(?![\n\t\u200c-\u200f])[\p{Cc}\p{Cf}\p{Cs}]/gu, "");
  if (!clean.trim()) return;
  let room = MAX_HANDED_TEXT_BYTES, end = 0;
  for (const letter of clean) {
    room -= new TextEncoder().encode(letter).length;
    if (room < 0) break;
    end += letter.length;
  }
  return { text: clean.slice(0, end), cut: end < clean.length };
}
