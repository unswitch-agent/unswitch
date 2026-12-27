import { MAX_EMAIL_ATTACHMENT_BYTES } from "../../shared/connector-files.ts";
import { asRecord } from "../../shared/record.ts";
import { DROPBOX_REV, validDropboxCursor, type DropboxPage, type DropboxPlace, type DropboxReadRequest, type DropboxSharing, type DropboxVersions } from "../connectors/direct/dropbox-protocol.ts";
import { dropboxDate, dropboxEntry, DropboxRefusal, unexpected, type DropboxSession } from "./dropbox-api.ts";

const text = (value: unknown) => typeof value === "string" && value ? value : undefined;
const list = (value: unknown): unknown[] => {
  if (!Array.isArray(value)) throw unexpected();
  return value;
};

function page(rows: unknown, reply: Record<string, unknown>, deleted = false): DropboxPage {
  if (typeof reply.has_more !== "boolean") throw unexpected();
  const wanted = list(rows).filter(row => (asRecord(row)?.[".tag"] === "deleted") === deleted);
  const entries = wanted.flatMap(row => dropboxEntry(row) ?? []);
  return { entries, omitted: wanted.length - entries.length, more: reply.has_more };
}

async function read(session: DropboxSession, path: string) {
  // Check first, so a large or online-only file is explained instead of failing halfway through a download.
  const details = await session.read("files/get_metadata", { path });
  const file = dropboxEntry(details);
  if (details[".tag"] === "folder") throw new Error("That Dropbox path is a folder. Browse it instead of reading it.");
  if (file?.kind !== "file") throw unexpected();
  if (file.onlineOnly) throw new Error("This file opens only in Dropbox.");
  if ((file.size ?? 0) > MAX_EMAIL_ATTACHMENT_BYTES) throw new Error("This file is over the 20 MiB reading limit.");
  if (typeof details.rev !== "string" || !DROPBOX_REV.test(details.rev)) throw unexpected();
  // Read exactly the version that was checked, even if the file is saved again meanwhile.
  const bytes = await session.download({ path: "rev:" + details.rev }, MAX_EMAIL_ATTACHMENT_BYTES);
  if (bytes.length !== file.size) throw new Error("The Dropbox download was incomplete. Try again.");
  return { name: file.name, data: bytes.toString("base64") };
}

async function details(session: DropboxSession, path: string) {
  try {
    return await session.read("files/get_metadata", { path, include_has_explicit_shared_members: true });
  } catch (error) {
    // Nothing is there, or a file stands where a folder would have to be.
    if (error instanceof DropboxRefusal && (error.tag === "not_found" || error.tag === "not_folder")) return;
    throw error;
  }
}

/** Finds an item and the shared folder around it. Only a shared folder itself says where it starts, and a new item
 * takes its readers from the closest folder that exists, so this looks upwards as far as needed. */
export async function inspectDropbox(session: DropboxSession, path: string): Promise<DropboxPlace> {
  const names = path.split("/").slice(1);
  if (names.length > 32) throw new Error("This Dropbox path has too many folders inside each other.");
  const level = (depth: number) => details(session, "/" + names.slice(0, depth).join("/"));
  const item = await level(names.length);
  let closest = names.length, found = item;
  while (!found && --closest > 0) found = await level(closest);
  const entry = found && dropboxEntry(found);
  if (found && (!entry || entry.kind === "deleted")) throw unexpected();
  if (!item && entry?.kind === "file") throw new Error("Part of that Dropbox path is a file, so it cannot hold anything.");

  const info = asRecord(found?.sharing_info) ?? {};
  const own = text(info.shared_folder_id);
  const holder = (item ? undefined : own) ?? text(info.parent_shared_folder_id);
  const { root, home } = session.access;
  let sharedIn: string | undefined;
  if (holder && holder !== home) {
    for (let depth = item ? closest - 1 : closest; depth > 0 && !sharedIn; depth--) {
      const above = depth === closest ? found : await level(depth);
      if (asRecord(above?.sharing_info)?.shared_folder_id === holder) sharedIn = dropboxEntry(above)?.path;
    }
  }
  // Anything directly in a team's own top folder is open to the team. A person's home folder is not.
  if (holder ? holder !== home : root !== home) sharedIn ??= "/";
  // A shared folder reports its own limits here, so they say nothing about the folder that holds it.
  const readOnly = info.read_only === true && !(item && own);
  const place = { ...(sharedIn ? { sharedIn } : {}), ...(readOnly ? { readOnly } : {}) };
  if (!item || !entry || entry.kind === "deleted") {
    return { path: (entry?.path ?? "") + "/" + names.slice(closest).join("/"), kind: "none", ...place };
  }
  const { id, rev } = item;
  if (typeof id !== "string" || !/^id:[\w-]{1,128}$/.test(id)) throw unexpected();
  if (entry.kind === "folder") return { path: entry.path, kind: "folder", id, ...(own ? { sharedId: own } : {}), ...place };
  if (typeof rev !== "string" || !DROPBOX_REV.test(rev)) throw unexpected();
  const { size, modified, onlineOnly } = entry;
  return { path: entry.path, kind: "file", id, rev, size, ...(modified ? { modified } : {}), ...(onlineOnly ? { onlineOnly } : {}),
    ...(item.has_explicit_shared_members === true ? { hasPeople: true } : {}), ...place };
}

async function versions(session: DropboxSession, path: string): Promise<DropboxVersions> {
  const reply = await session.read("files/list_revisions", { path, mode: "path", limit: 20 });
  if (typeof reply.is_deleted !== "boolean") throw unexpected();
  return { deleted: reply.is_deleted, more: reply.has_more === true, versions: list(reply.entries).map(row => {
    const { rev, size, server_modified: modified } = asRecord(row) ?? {};
    if (typeof rev !== "string" || !DROPBOX_REV.test(rev) || typeof size !== "number" || !dropboxDate(modified)) throw unexpected();
    return { rev, size, modified: String(modified) };
  }) };
}

export function dropboxLink(raw: unknown): DropboxSharing["links"][number] | undefined {
  const row = asRecord(raw), permissions = asRecord(row?.link_permissions);
  const tag = (value: unknown) => asRecord(value)?.[".tag"];
  if (typeof row?.url !== "string" || !/^https:\/\/(www\.)?dropbox\.com\/[!-~]{1,2000}$/.test(row.url)) return;
  const audience = tag(permissions?.effective_audience) ?? tag(permissions?.resolved_visibility);
  const access = tag(permissions?.link_access_level);
  const expires = dropboxDate(row.expires);
  return { url: row.url, access: access === "editor" ? "edit" : access === "viewer" ? "view" : "unknown",
    audience: audience === "public" || audience === "password" ? "public" : audience === "team" || audience === "team_only" || audience === "team_and_password" ? "team" : "limited",
    ...(expires ? { expires } : {}),
    ...(permissions?.require_password === true || audience === "password" || audience === "team_and_password" ? { password: true } : {}) };
}

/** Links made for this item itself. A link to a folder above it also opens it, and belongs to that folder. */
export async function dropboxLinks(session: DropboxSession, id: string) {
  const links: { url: string; revocable: boolean; link: DropboxSharing["links"][number] }[] = [];
  let cursor: string | undefined;
  for (let pages = 0; pages < 5; pages++) {
    const reply = await session.read("sharing/list_shared_links", { path: id, direct_only: true, ...(cursor ? { cursor } : {}) });
    for (const row of list(reply.links)) {
      const link = dropboxLink(row);
      if (!link) throw unexpected();
      links.push({ url: link.url, link, revocable: asRecord(asRecord(row)?.link_permissions)?.can_revoke === true });
    }
    if (reply.has_more !== true) return links;
    if (!validDropboxCursor(reply.cursor)) throw unexpected();
    cursor = reply.cursor;
  }
  throw new Error("This item has too many links to show. Check them in Dropbox.");
}

function people(reply: Record<string, unknown>): DropboxSharing["people"] {
  const access = (row: Record<string, unknown>) => String(asRecord(row.access_type)?.[".tag"] ?? "unknown").replaceAll("_", " ");
  const rows = (key: string) => list(reply[key]).map(row => asRecord(row) ?? {});
  const common = (row: Record<string, unknown>) => ({ access: access(row), ...(row.is_inherited === true ? { inherited: true as const } : {}) });
  const person = (row: unknown) => {
    const { display_name: name, email } = asRecord(row) ?? {};
    return { name: text(name) ?? text(email) ?? "Unknown", ...(text(email) ? { email: text(email) } : {}) };
  };
  return [
    ...rows("users").map(row => ({ ...person(row.user), ...common(row) })),
    ...rows("groups").map(row => ({ name: text(asRecord(row.group)?.group_name) ?? "Unknown", group: true as const, ...common(row) })),
    ...rows("invitees").map(row => {
      const email = text(asRecord(row.invitee)?.email);
      return { name: email ?? "Unknown", ...(email ? { email } : {}), invited: true as const, ...common(row) };
    }),
  ];
}

async function sharing(session: DropboxSession, path: string): Promise<DropboxSharing> {
  const place = await inspectDropbox(session, path);
  if (!place.id) throw new Error("Dropbox has no file or folder at that path.");
  const { id, sharedId, sharedIn, kind } = place;
  // Nobody else can open a private item, and Dropbox answers for shared ones only.
  const members = kind === "file" ? (place.hasPeople || sharedIn) && session.read("sharing/list_file_members", { file: id, limit: 100 })
    : sharedId && session.read("sharing/list_folder_members", { shared_folder_id: sharedId, limit: 100 });
  const [links, reply] = await Promise.all([dropboxLinks(session, id), members || undefined]);
  return { path: place.path, ...(sharedIn ? { sharedIn } : {}), links: links.map(row => row.link), people: reply ? people(reply) : [], more: Boolean(reply?.cursor) };
}

/** Runs one reviewed read. Nothing here can change Dropbox. */
export async function readDropbox(session: DropboxSession, request: DropboxReadRequest) {
  switch (request.op) {
    case "read": return read(session, request.path);
    case "inspect": return inspectDropbox(session, request.path);
    case "versions": return versions(session, request.path);
    case "sharing": return sharing(session, request.path);
    case "search": {
      const reply = await session.read("files/search_v2", {
        query: request.query, options: { max_results: 50, file_status: "active", ...(request.path ? { path: request.path } : {}) },
      });
      return page(list(reply.matches).map(match => asRecord(asRecord(match)?.metadata)?.metadata ?? {}), reply);
    }
    case "list": {
      const reply = request.cursor
        ? await session.read("files/list_folder/continue", { cursor: request.cursor })
        : await session.read("files/list_folder", { path: request.path, limit: 200, ...(request.deleted ? { include_deleted: true } : {}) });
      const result = page(reply.entries, reply, request.deleted);
      if (!result.more) return result;
      if (!validDropboxCursor(reply.cursor)) throw unexpected();
      return { ...result, cursor: reply.cursor };
    }
  }
}
