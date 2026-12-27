import { asRecord } from "../../shared/record.ts";
import { boundedBody } from "../connectors/bounded-http.ts";
import { validDropboxPath, type DropboxEntry } from "../connectors/direct/dropbox-protocol.ts";
import { isolatedFetch } from "../egress/dispatch.ts";
import { isPermissionRefusal } from "./protocol.ts";
import { authorizeProviderSend } from "./provider-authority.ts";

const api = "https://api.dropboxapi.com";
const content = "https://content.dropboxapi.com";
const maxReply = 8 * 1024 * 1024;
export const unexpected = () => new Error("Dropbox sent an unexpected reply. Try again.");
const unconfirmed = () => new Error("Dropbox did not confirm this change. Check the item in Dropbox before trying again.");

/** `root` is the folder every path starts from. In a team space it differs from `home`, the person's own folder. */
export interface DropboxRoots { root: string; home: string }
export type DropboxAccess = DropboxRoots & { token: string };

export function dropboxRoots(info: unknown): DropboxRoots | undefined {
  const { root_namespace_id: root, home_namespace_id: home } = asRecord(info) ?? {};
  const valid = (id: unknown): id is string => typeof id === "string" && /^[-\w:]{1,128}$/.test(id);
  return valid(root) && valid(home) ? { root, home } : undefined;
}

/** Dropbox answered and did nothing. Any other failure leaves the result of a change unknown. */
export class DropboxRefusal extends Error {
  readonly tag?: string;
  constructor(message: string, tag?: string) {
    super(message);
    this.tag = tag;
  }
}

/** The person joined, left or changed teams. Dropbox names the new root in its refusal. */
export class DropboxRootChanged extends DropboxRefusal {
  readonly roots: DropboxRoots;
  constructor(roots: DropboxRoots) {
    super("The Dropbox team folder changed. Browse again.");
    this.roots = roots;
  }
}

/** Dropbox names each problem with tags. Its text can hold a path, so only match the tags and never repeat them. */
const wording = new Map(Object.entries({
  not_found: "Dropbox has no file or folder at that path.",
  not_folder: "That Dropbox path is a file. Read it instead of browsing it.",
  not_file: "That Dropbox path is a folder. Browse it instead of reading it.",
  reset: "The Dropbox folder changed while browsing. Start again without a cursor.",
  restricted_content: "Dropbox restricts access to this file.",
  unsupported_file: "This file opens only in Dropbox.",
  locked: "Someone has locked this file in Dropbox.",
  conflict: "Something in Dropbox is already in the way at that path. Choose another name.",
  malformed_path: "Dropbox cannot use that path.",
  disallowed_name: "Dropbox does not allow that name.",
  no_write_permission: "The connected account can only view this part of Dropbox.",
  access_restricted: "The connected account can only view this part of Dropbox.",
  no_permission: "Dropbox does not let the connected account make this change.",
  access_denied: "Dropbox does not let the connected account share this.",
  insufficient_space: "There is not enough space left in Dropbox.",
  insufficient_quota: "There is not enough space left in Dropbox.",
  payload_too_large: "This file is too large for Dropbox to accept here.",
  team_folder: "Dropbox only allows this change to a team folder in its own settings.",
  too_many_files: "This folder holds too many files for one change. Choose a smaller folder.",
  too_many_write_operations: "Dropbox is busy with other changes there. Try again shortly.",
  cant_move_folder_into_itself: "A folder cannot be placed inside itself.",
  cant_copy_shared_folder: "Dropbox cannot copy a shared folder. Copy its contents instead.",
  cant_nest_shared_folder: "Dropbox cannot place a shared folder inside another one.",
  cant_move_shared_folder: "Dropbox cannot move this shared folder.",
  cant_transfer_ownership: "This move would change who owns the files. Do it in Dropbox.",
  invalid_revision: "Dropbox no longer has that version.",
  in_progress: "Dropbox is still restoring this file. Try again shortly.",
  inside_shared_folder: "This folder is inside a shared folder, so share the outer folder instead.",
  contains_shared_folder: "This folder already contains a shared folder, so Dropbox cannot share it as a whole.",
  folder_is_inside_shared_folder: "This folder is inside a shared folder, so stop sharing the outer folder instead.",
  email_not_verified: "Verify this account’s email address in Dropbox first.",
  email_unverified: "Verify this account’s email address in Dropbox first.",
  invalid_settings: "Dropbox does not offer this kind of link for this item or plan.",
  not_authorized: "Dropbox does not offer this kind of link for this item or plan.",
  shared_link_already_exists: "This item already has a link with other settings. Remove its links first, then create the new one.",
  disallowed_shared_link_policy: "The Dropbox team’s rules do not allow this.",
  team_policy_disallows_member_policy: "The Dropbox team’s rules do not allow this.",
  cant_share_outside_team: "The Dropbox team’s rules do not allow sharing with people outside it.",
  insufficient_plan: "The Dropbox plan does not allow sharing with these people.",
  invalid_member: "Dropbox does not recognise this address.",
  invalid_email: "Dropbox does not recognise one of these addresses.",
  no_explicit_access: "This person’s access comes from a folder above. Change it there.",
  not_a_member: "Dropbox finds no such member of this folder.",
  member_error: "Dropbox could not change this person’s access.",
  folder_owner: "The owner of a folder cannot be removed from it.",
  group_access: "This person has access through a group. Change it in Dropbox.",
  rate_limit: "Dropbox is limiting invitations. Try again later.",
  too_many_pending_invites: "Dropbox has too many unanswered invitations for this account.",
  too_many_members: "This Dropbox folder already has the most people it can hold.",
  banned_member: "Dropbox does not let this account share.",
}));

/** The most specific tag comes last. */
export function dropboxProblem(tags: string[]): DropboxRefusal {
  const tag = tags.findLast(name => wording.has(name));
  return new DropboxRefusal((tag && wording.get(tag)) ?? "Dropbox refused this request.", tag);
}

/** Collects the tags of an error that arrived inside a successful reply, such as one refused person. */
export function dropboxTags(value: unknown): string[] {
  const tags: string[] = [];
  for (let next = asRecord(value); next && tags.length < 8;) {
    const tag = next[".tag"];
    if (typeof tag !== "string") break;
    tags.push(tag);
    next = asRecord(next[tag]);
  }
  return tags;
}

/** Some refusals are plain text. A parse error would repeat part of a private reply, so drop it. */
function json(bytes: Buffer): unknown {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    return undefined;
  }
}

function explain(status: number, reply: Record<string, unknown> | undefined, retryAfter: string | null): Error {
  if (status === 401) return new DropboxRefusal("Dropbox no longer accepts this sign-in. Reconnect the account in Connections.");
  if (status === 403) return new DropboxRefusal("Dropbox does not allow this for the connected account.");
  if (status === 422) {
    const roots = dropboxRoots(asRecord(reply?.error)?.invalid_root);
    return roots ? new DropboxRootChanged(roots) : new DropboxRefusal("This Dropbox folder is no longer available to the account.");
  }
  if (status === 429) {
    const seconds = /^\d{1,5}$/.test(retryAfter ?? "") ? Number(retryAfter) : 0;
    return new DropboxRefusal(seconds ? `Dropbox is limiting requests. Try again in ${seconds} seconds.` : "Dropbox is limiting requests. Try again shortly.");
  }
  if (status >= 500) return new Error("Dropbox is having a problem. Try again later.");
  return dropboxProblem(status === 409 && typeof reply?.error_summary === "string" ? reply.error_summary.split("/") : []);
}

export const dropboxDate = (value: unknown) =>
  typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value) ? value : undefined;

export function dropboxEntry(raw: unknown): DropboxEntry | undefined {
  const item = asRecord(raw);
  const kind = item?.[".tag"];
  if (!item || (kind !== "file" && kind !== "folder" && kind !== "deleted")) return;
  const { name, path_display: path, size } = item;
  const modified = dropboxDate(item.server_modified);
  // An item outside the account's folders has no path, so it cannot be opened by one.
  if (typeof name !== "string" || !name || !path || !validDropboxPath(path)) return;
  if (kind !== "file") return { kind, name, path };
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) return;
  return { kind, name, path, size,
    ...(modified ? { modified } : {}),
    ...(item.is_downloadable === false ? { onlineOnly: true } : {}) };
}

/** A header holds plain ASCII, so Dropbox takes every other character as an escape. */
const headerJson = (value: object) => JSON.stringify(value).replace(/[\u007f-\uffff]/g, ch => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"));

/** Requests for one reviewed operation. The token stays in the broker. */
export class DropboxSession {
  constructor(private readonly send: typeof fetch, readonly access: DropboxAccess, readonly signal: AbortSignal) {}

  private async request(url: string, init: { headers: Record<string, string>; body?: string | Uint8Array<ArrayBuffer> }, change: boolean) {
    const signal = AbortSignal.any([this.signal, AbortSignal.timeout(120_000)]);
    await authorizeProviderSend();
    signal.throwIfAborted();
    let response: Response;
    try {
      response = await this.send(url, {
        method: "POST", redirect: "error", signal, body: init.body,
        headers: { ...init.headers, Authorization: "Bearer " + this.access.token,
          // Without this header Dropbox leaves out a team's shared folders.
          "Dropbox-API-Path-Root": JSON.stringify({ ".tag": "root", root: this.access.root }) },
      });
    } catch (error) {
      throw change && !isPermissionRefusal(error) ? unconfirmed() : error;
    }
    if (response.redirected || (response.status >= 300 && response.status < 400)) {
      await response.body?.cancel();
      throw change ? unconfirmed() : unexpected();
    }
    if (response.status !== 200) {
      const reply = asRecord(json(await boundedBody(response, 64 * 1024).catch(() => Buffer.alloc(0))));
      const error = explain(response.status, reply, response.headers.get("retry-after"));
      throw change && !(error instanceof DropboxRefusal) ? unconfirmed() : error;
    }
    return response;
  }

  private async reply(response: Response, change: boolean) {
    const body = await boundedBody(response, maxReply).then(json, () => undefined);
    // Some changes answer with "null".
    if (body === undefined || (body === null && !change)) throw change ? unconfirmed() : unexpected();
    return body;
  }

  private async rpc(route: string, args: object, change: boolean) {
    const response = await this.request(api + "/2/" + route, { headers: { "Content-Type": "application/json" }, body: JSON.stringify(args) }, change);
    return this.reply(response, change);
  }

  async read(route: string, args: object): Promise<Record<string, unknown>> {
    const reply = asRecord(await this.rpc(route, args, false));
    if (!reply) throw unexpected();
    return reply;
  }

  /** Once this leaves, only a refusal from Dropbox proves that nothing changed. */
  change(route: string, args: object) { return this.rpc(route, args, true); }

  async upload(args: object, bytes: Uint8Array<ArrayBuffer>) {
    const response = await this.request(content + "/2/files/upload",
      { headers: { "Content-Type": "application/octet-stream", "Dropbox-API-Arg": headerJson(args) }, body: bytes }, true);
    return this.reply(response, true);
  }

  async download(args: object, limit: number) {
    const response = await this.request(content + "/2/files/download", { headers: { "Dropbox-API-Arg": headerJson(args) } }, false);
    return boundedBody(response, limit);
  }

  /** Dropbox finishes some sharing changes in the background. Undefined means that it is still working. */
  async finished(route: string, id: unknown): Promise<Record<string, unknown> | undefined> {
    if (typeof id !== "string" || !id) throw unconfirmed();
    const deadline = Date.now() + 30_000;
    for (let wait = 250; ; wait = Math.min(wait * 2, 4000)) {
      // The change is already under way, so even a refused question about it proves nothing.
      const reply = asRecord(await this.change(route, { async_job_id: id }).catch(() => undefined));
      if (reply?.[".tag"] === "complete") return reply;
      if (reply?.[".tag"] === "failed") throw dropboxProblem(dropboxTags(reply));
      if (reply?.[".tag"] !== "in_progress") throw unconfirmed();
      if (Date.now() + wait > deadline) return;
      await new Promise(resolve => setTimeout(resolve, wait));
      this.signal.throwIfAborted();
    }
  }
}

export function dropboxFetch(dataDir: string, testingFetch?: typeof fetch): typeof fetch {
  if (process.env.NODE_ENV === "test" && testingFetch) return testingFetch;
  return isolatedFetch(dataDir, {
    authorize: url => {
      if (url.origin !== api && url.origin !== content) throw new Error("Unsupported Dropbox address.");
    },
    responseLimit: 20 * 1024 * 1024,
  });
}
