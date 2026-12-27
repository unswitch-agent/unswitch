// The only Dropbox requests the app can make. The broker and the reviewed tool check the same shape.
import path from "node:path";
import { isRecord } from "../../../shared/record.ts";
import type { SensitiveScope } from "../../../shared/sensitive-changes.ts";
import { normalizeRecipientEmail } from "../../../shared/mail-address.ts";
import { hasUnsafePathChars, INVISIBLE_OR_BIDI_RE, isAutoRunOrScript } from "../../files/rules.mjs";
import type { DirectAccountSecret } from "./store.ts";

/** Dropbox compares the whole redirect address, so only the ports registered for the app work. */
export const DROPBOX_PORTS = [28787, 28788, 28789] as const;
export const DROPBOX_PORTS_BUSY = `Dropbox sign-in needs port ${DROPBOX_PORTS.slice(0, -1).join(", ")} or ${DROPBOX_PORTS.at(-1)} on this computer. Close an app using one of them and try again.`;
export const MAX_DROPBOX_PEOPLE = 20;

export interface DropboxEntry {
  kind: "file" | "folder" | "deleted";
  name: string;
  path: string;
  size?: number;
  modified?: string;
  /** Paper and Google files have no contents to download. */
  onlineOnly?: true;
}
/** `omitted` counts items Dropbox returned without a usable path. */
export interface DropboxPage { entries: DropboxEntry[]; omitted: number; more: boolean; cursor?: string }

/** What is at a path, and who else sees it there. A change carries what was reviewed, and the broker looks again first. */
export interface DropboxPlace {
  /** As Dropbox writes it, up to the last folder that exists. */
  path: string;
  kind: "file" | "folder" | "none";
  id?: string;
  rev?: string;
  size?: number;
  modified?: string;
  onlineOnly?: true;
  /** The shared folder that holds this path. "/" stands for a team's own top folder. */
  sharedIn?: string;
  /** Set on a folder that is itself shared. */
  sharedId?: string;
  /** Set on a file that was shared with people directly. */
  hasPeople?: true;
  readOnly?: true;
}

export interface DropboxVersions { deleted: boolean; more: boolean; versions: { rev: string; size: number; modified: string }[] }

export interface DropboxSharing {
  path: string;
  sharedIn?: string;
  links: { url: string; access: "view" | "edit" | "unknown"; audience: "public" | "team" | "limited"; expires?: string; password?: true }[];
  people: { name: string; email?: string; access: string; inherited?: true; invited?: true; group?: true }[];
  more: boolean;
}

/** What a finished change reports. `failed` names people Dropbox refused, and `pending` means that Dropbox is still working. */
export interface DropboxChanged {
  path: string;
  link?: DropboxSharing["links"][number];
  failed?: { person: string; reason: string }[];
  removed?: number;
  pending?: true;
}

type Reading =
  | { op: "list"; path: string; cursor?: string; deleted?: true }
  | { op: "search"; query: string; path: string }
  | { op: "read" | "inspect" | "versions" | "sharing"; path: string };
export type DropboxChange =
  | { op: "createFolder" | "delete"; path: string }
  | { op: "upload"; path: string; data: string; sha256: string }
  | { op: "move" | "copy"; path: string; to: string }
  | { op: "restore"; path: string; rev: string }
  | { op: "link"; path: string; access: "view" | "edit"; audience: "public" | "team" }
  | { op: "invite"; path: string; access: "view" | "edit"; people: string[]; message?: string }
  | { op: "unshare"; path: string; who: string };
type Account = { accountId: string; connectedAt: number };
export type DropboxReadRequest = Account & Reading;
export type DropboxChangeRequest = Account & DropboxChange & { reviewed: DropboxPlace[] };
export type DropboxRequest = DropboxReadRequest | DropboxChangeRequest;
type Op = DropboxRequest["op"];

const invalid = () => new Error("Choose a valid Dropbox path or search.");
const control = /[\u0000-\u001f\u007f]/;
export const DROPBOX_REV = /^[0-9a-f]{9,64}$/;

/** The root is an empty string. Every other path starts with a slash and has no slash or space at the end. */
export function validDropboxPath(value: unknown): value is string {
  return value === "" || (typeof value === "string" && value.length <= 4096 && /^\/[^/]/.test(value) &&
    !/[/\s]$/.test(value) && !value.includes("//") && !control.test(value));
}

/** Dropbox does not describe what a cursor looks like. Only keep it to one printable line. */
export function validDropboxCursor(cursor: unknown): cursor is string {
  return typeof cursor === "string" && /^[!-~]{1,4096}$/.test(cursor);
}

/** Accept a path the way a person writes it. Dropbox itself ignores letter case. */
export function dropboxPath(raw: unknown): string {
  if (raw !== undefined && typeof raw !== "string") throw invalid();
  const trimmed = (raw ?? "").trim().replace(/^\/+|\/+$/g, "").trimEnd();
  const value = trimmed && trimmed !== "." ? "/" + trimmed : "";
  if (!validDropboxPath(value)) throw invalid();
  return value;
}

/** The folder that holds an item. "/" is the top level. */
export const dropboxFolder = (value: string) => path.posix.dirname(value);

/** Dropbox copies a file to every computer that syncs the folder. A script or an app's settings must not arrive that way.
 * An item that keeps its name was already there, and a folder only matters for what it can hold. */
function checkNewPath(value: string, folder: boolean, from?: string) {
  const kept = from !== undefined && path.posix.basename(from) === path.posix.basename(value);
  if (value.split("/").some(part => part === "." || part === "..")) throw invalid();
  // Folders above it may already have such a name, and the card makes these characters visible.
  if (!kept && hasUnsafePathChars(path.posix.basename(value))) throw new Error("That name contains hidden characters. Choose another name.");
  const plain = value.replace(INVISIBLE_OR_BIDI_RE, "");
  const container = folder ? plain : dropboxFolder(plain);
  // Programs keep their settings in names that start with a dot.
  if ((kept && !folder ? container : plain).includes("/.") || isAutoRunOrScript(path.posix.join(container, "file.txt")) ||
      (!folder && !kept && isAutoRunOrScript(plain))) {
    throw new Error("Scripts and app settings files cannot be saved to Dropbox, because they could run on a computer that syncs the folder.");
  }
}

const fields = {
  list: ["path", "cursor", "deleted"], search: ["path", "query"],
  read: ["path"], inspect: ["path"], versions: ["path"], sharing: ["path"],
  createFolder: ["path", "reviewed"], delete: ["path", "reviewed"], upload: ["path", "data", "sha256", "reviewed"],
  move: ["path", "to", "reviewed"], copy: ["path", "to", "reviewed"], restore: ["path", "rev", "reviewed"],
  link: ["path", "access", "audience", "reviewed"], invite: ["path", "access", "people", "message", "reviewed"],
  unshare: ["path", "who", "reviewed"],
} as const satisfies Record<Op, readonly string[]>;
const isOp = (op: unknown): op is Op => typeof op === "string" && Object.hasOwn(fields, op);

const placeFields = ["path", "kind", "id", "rev", "size", "modified", "onlineOnly", "sharedIn", "sharedId", "hasPeople", "readOnly"];
function isPlace(value: unknown): value is DropboxPlace {
  return isRecord(value) && Object.keys(value).every(key => placeFields.includes(key)) && validDropboxPath(value.path) && value.path !== "" &&
    (value.kind === "file" || value.kind === "folder" || value.kind === "none") &&
    (value.sharedIn === undefined || value.sharedIn === "/" || (validDropboxPath(value.sharedIn) && value.sharedIn !== ""));
}

export function dropboxPerson(value: unknown): string {
  const email = normalizeRecipientEmail(value);
  if (!email) throw new Error("Use one complete email address for each person.");
  return email;
}

function checkedReading(op: Reading["op"], params: Record<string, unknown>, value: string): Reading {
  const { query, cursor, deleted } = params;
  if (op === "search") {
    if (typeof query !== "string" || !query.trim() || query.length > 200 || control.test(query)) throw invalid();
    return { op, query, path: value };
  }
  if (op !== "list") {
    if (!value) throw invalid();
    return { op, path: value };
  }
  if ((cursor !== undefined && !validDropboxCursor(cursor)) || (deleted !== undefined && deleted !== true)) throw invalid();
  return { op, path: value, ...(cursor === undefined ? {} : { cursor }), ...(deleted ? { deleted } : {}) };
}

function checkedChange(op: DropboxChange["op"], params: Record<string, unknown>, value: string): DropboxChange {
  const { to, data, sha256, rev, access, audience, people, message, who } = params;
  if (!value) throw new Error("Choose a file or folder inside Dropbox, not its top level.");
  switch (op) {
    case "createFolder": case "delete": return { op, path: value };
    case "upload":
      if (typeof data !== "string" || typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256)) throw invalid();
      return { op, path: value, data, sha256 };
    case "move": case "copy":
      if (!validDropboxPath(to) || !to) throw invalid();
      return { op, path: value, to };
    case "restore":
      if (typeof rev !== "string" || !DROPBOX_REV.test(rev)) throw new Error("Choose a version from dropbox_versions.");
      return { op, path: value, rev };
    case "link":
      if ((access !== "view" && access !== "edit") || (audience !== "public" && audience !== "team")) throw invalid();
      return { op, path: value, access, audience };
    case "invite":
      if ((access !== "view" && access !== "edit") || !Array.isArray(people) || !people.length || people.length > MAX_DROPBOX_PEOPLE ||
          new Set(people).size !== people.length || people.some(person => dropboxPerson(person) !== person) ||
          (message !== undefined && (typeof message !== "string" || !message.trim() || message.length > 1000))) {
        throw new Error(`Choose one to ${MAX_DROPBOX_PEOPLE} different people and a message of up to 1,000 characters.`);
      }
      return { op, path: value, access, people: [...people], ...(message === undefined ? {} : { message }) };
    case "unshare":
      // One address, or everyone who was invited, or every link.
      if (typeof who !== "string" || (who !== "people" && who !== "links" && dropboxPerson(who) !== who)) throw invalid();
      return { op, path: value, who };
  }
}

const isReading = (op: Op): op is Reading["op"] => !(fields[op] as readonly string[]).includes("reviewed");

export function checkedDropboxRequest(params: unknown): DropboxRequest {
  if (!isRecord(params) || !isOp(params.op)) throw invalid();
  const { op, accountId, connectedAt, path: value, reviewed } = params;
  const allowed: readonly string[] = ["op", "accountId", "connectedAt", ...fields[op]];
  if (Object.keys(params).some(key => !allowed.includes(key)) || typeof accountId !== "string" || !accountId ||
      typeof connectedAt !== "number" || !Number.isSafeInteger(connectedAt) || !validDropboxPath(value)) throw invalid();
  const account = { accountId, connectedAt };
  if (isReading(op)) return { ...account, ...checkedReading(op, params, value) };
  const change = checkedChange(op, params, value);
  if (!Array.isArray(reviewed) || reviewed.length !== dropboxPaths(change).length || !reviewed.every(isPlace)) throw invalid();
  if (change.op === "createFolder" || change.op === "upload") checkNewPath(value, change.op === "createFolder");
  if ("to" in change) checkNewPath(change.to, reviewed[0]?.kind === "folder", value);
  return { ...account, ...change, reviewed: structuredClone(reviewed) };
}

/** The paths to look at before a change, in the order of `reviewed`. */
export const dropboxPaths = (change: DropboxChange) => "to" in change ? [change.path, change.to] : [change.path];
export const changesDropbox = (request: DropboxRequest): request is DropboxChangeRequest => "reviewed" in request;

export function dropboxEffect(params: unknown): "read" | "write" | "delete" {
  const request = checkedDropboxRequest(params);
  return !changesDropbox(request) ? "read" : request.op === "delete" ? "delete" : "write";
}

/** The saved permissions a change needs. None means a routine edit that only the account can see. */
export function dropboxScopes(request: DropboxChangeRequest): SensitiveScope[] {
  const [item, destination] = request.reviewed;
  if (!item) throw invalid();
  const seenBy = (...folders: (string | undefined)[]) =>
    [...new Set(folders.filter(folder => folder !== undefined))].map(target => ({ effect: "changeShared" as const, target }));
  switch (request.op) {
    case "createFolder": return seenBy(item.sharedIn);
    case "upload": case "restore": return seenBy(item.sharedIn ?? (item.hasPeople && item.path));
    case "move": return seenBy(item.sharedIn, destination?.sharedIn);
    case "copy": return seenBy(destination?.sharedIn);
    case "delete": return [{ effect: "deleteFiles", target: dropboxFolder(item.path) }];
    case "link": return [{ target: item.path, effect: request.audience === "public"
      ? request.access === "edit" ? "publicEditLink" : "publicViewLink"
      : request.access === "edit" ? "orgEditLink" : "orgViewLink" }];
    case "invite": return [{ target: item.path, effect: request.access === "edit" ? "shareEdit" : "shareRead" }];
    case "unshare": return [{ target: item.path, effect: "stopSharing" }];
  }
}

const from = (account: Pick<DirectAccountSecret, "id" | "connectedAt">) => ({ accountId: account.id, connectedAt: account.connectedAt });
export const dropboxRequest = (account: Pick<DirectAccountSecret, "id" | "connectedAt">, operation: Reading) =>
  checkedDropboxRequest({ ...from(account), ...operation }) as DropboxReadRequest;
export const dropboxChangeRequest = (account: Pick<DirectAccountSecret, "id" | "connectedAt">, change: DropboxChange, reviewed: DropboxPlace[]) =>
  checkedDropboxRequest({ ...from(account), ...change, reviewed }) as DropboxChangeRequest;
