// Files and folders that someone picked in the file manager of this computer and sent here. The launcher hands their
// locations to the vault process, which checks them and gives out an ID that works once. See server/broker/handed-files.ts.

/** As many as a chat can hold. */
export const MAX_HANDED = 64;
/** What a chat can hold together. */
export const MAX_HANDED_BYTES = 256 * 1024 ** 2;
/** How many of those that were too many are named. */
export const MAX_LEFT_NAMED = 20;
/** For the locations, before anything about them is known. */
export const MAX_HANDED_REQUEST_BYTES = 256 * 1024;

export const isHandedId = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{32}$/.test(value);

/**
 * Why something was left out: a private location, not there (anymore), over the size limit for one file, more than one chat
 * takes, a folder that can't be shared, or something that is neither a file nor a folder.
 */
export const LEFT_OUT = ["private", "missing", "large", "many", "folder", "kind"] as const;
export type LeftOut = typeof LEFT_OUT[number];

export interface HandedFile { index: number; name: string; bytes: number }
/** A folder is never copied. `shared` says whether the assistant can already open it. */
export interface HandedFolder { name: string; path: string; shared: boolean }

export interface Handed {
  files: HandedFile[];
  folders: HandedFolder[];
  left: { name: string; why: LeftOut }[];
  /** Further ones that were too many as well, without their names. */
  more?: number;
  /** The skill to start with them. Without one they wait in a new message. */
  skill?: string;
  /** Show the list of skills next to them. */
  choose?: true;
}
