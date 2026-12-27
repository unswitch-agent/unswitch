import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { asRecord } from "../../shared/record.ts";
import { dropboxPaths, type DropboxChanged, type DropboxChangeRequest, type DropboxPlace } from "../connectors/direct/dropbox-protocol.ts";
import { dropboxEntry, dropboxProblem, DropboxRefusal, dropboxTags, type DropboxSession } from "./dropbox-api.ts";
import { dropboxLink, dropboxLinks, inspectDropbox } from "./dropbox-files.ts";

const changed = () => new Error("This Dropbox item changed after it was reviewed. Review the request again.");
/** A request that names a version is only refused for a conflict when the file is no longer that version. */
const sameVersion = <T>(item: DropboxPlace, change: Promise<T>) => change.catch((error: unknown) => {
  throw item.rev && error instanceof DropboxRefusal && error.tag === "conflict" ? changed() : error;
});

type Of<Op extends DropboxChangeRequest["op"]> = Extract<DropboxChangeRequest, { op: Op }>;
const member = (email: string) => ({ ".tag": "email", email });

/** The path Dropbox reports, or the reviewed one when a reply leaves it out. */
function saved(reply: unknown, fallback: string): DropboxChanged {
  const item = asRecord(asRecord(reply)?.metadata) ?? { ".tag": "file", ...asRecord(reply) };
  return { path: dropboxEntry(item)?.path ?? fallback };
}

function upload(session: DropboxSession, request: Of<"upload">, item: DropboxPlace) {
  const bytes = Buffer.from(request.data, "base64");
  if (createHash("sha256").update(bytes).digest("hex") !== request.sha256) throw new Error("The file changed. Review the request again.");
  // Without a version Dropbox only adds the file. With one it only replaces that version, so a newer edit is never lost.
  return sameVersion(item, session.upload({ path: item.path, mode: item.rev ? { ".tag": "update", update: item.rev } : "add",
    autorename: false, strict_conflict: true }, new Uint8Array(bytes)));
}

async function link(session: DropboxSession, request: Of<"link">, item: DropboxPlace, id: string): Promise<DropboxChanged> {
  const { access, audience } = request;
  const current = (await dropboxLinks(session, id)).map(row => row.link);
  // Dropbox keeps one link for each kind of access, so an item may already have the one that was asked for.
  const same = current.find(row => row.access === access && row.audience === audience);
  if (same) return { path: item.path, link: same };
  if (current.some(row => row.access === access)) {
    throw dropboxProblem(["shared_link_already_exists"]);
  }
  const created = dropboxLink(await session.change("sharing/create_shared_link_with_settings", {
    path: id, settings: { audience: { ".tag": audience }, access: { ".tag": access === "edit" ? "editor" : "viewer" } },
  }));
  if (!created) throw new Error("Dropbox did not confirm this link. Check the item in Dropbox before trying again.");
  if ((created.audience === "public" && audience === "team") || (created.access === "edit" && access === "view")) {
    await session.change("sharing/revoke_shared_link", { url: created.url });
    throw new DropboxRefusal("Dropbox made a link that opens to more people than requested, so it was removed again.");
  }
  return { path: item.path, link: created };
}

async function sharedFolder(session: DropboxSession, item: DropboxPlace, id: string) {
  if (item.sharedId) return item.sharedId;
  const started = asRecord(await session.change("sharing/share_folder", { path: id, force_async: false }));
  const done = started?.[".tag"] === "async_job_id" ? await session.finished("sharing/check_share_job_status", started.async_job_id) : started;
  if (!done) throw new Error("Dropbox is still turning this into a shared folder. Nobody was invited yet. Try again shortly.");
  if (typeof done.shared_folder_id !== "string") throw new Error("Dropbox did not confirm the shared folder. Nobody was invited. Check it in Dropbox.");
  return done.shared_folder_id;
}

async function invite(session: DropboxSession, request: Of<"invite">, item: DropboxPlace, id: string): Promise<DropboxChanged> {
  const access = { ".tag": request.access === "edit" ? "editor" : "viewer" };
  const message = request.message ? { custom_message: request.message } : {};
  if (item.kind === "folder") {
    const folder = await sharedFolder(session, item, id);
    try {
      await session.change("sharing/add_folder_member", { shared_folder_id: folder, quiet: false, ...message,
        members: request.people.map(email => ({ member: member(email), access_level: access })) });
    } catch (error) {
      if (item.sharedId || !(error instanceof DropboxRefusal)) throw error;
      throw new DropboxRefusal(error.message + " The folder is now a shared folder, but nobody was invited.");
    }
    return { path: item.path };
  }
  const reply = await session.change("sharing/add_file_member", { file: id, members: request.people.map(member), access_level: access, quiet: false, ...message });
  const results = Array.isArray(reply) ? reply.map(asRecord) : [];
  const failed = request.people.flatMap(person => {
    const result = results.find(row => String(asRecord(row?.member)?.email).toLowerCase() === person)?.result;
    if (asRecord(result)?.[".tag"] === "success") return [];
    return [{ person, reason: result ? dropboxProblem(dropboxTags(result)).message : "Dropbox did not confirm this person." }];
  });
  return { path: item.path, ...(failed.length ? { failed } : {}) };
}

async function unshare(session: DropboxSession, { who }: Of<"unshare">, item: DropboxPlace, id: string): Promise<DropboxChanged> {
  const { path } = item;
  if (who === "links") {
    const links = await dropboxLinks(session, id);
    if (!links.length) throw new DropboxRefusal("This item has no link of its own to remove.");
    if (links.some(row => !row.revocable)) throw new DropboxRefusal("The connected account cannot remove every link to this item. Check it in Dropbox.");
    for (const { url } of links) await session.change("sharing/revoke_shared_link", { url });
    return { path, removed: links.length };
  }
  if (item.kind === "file") {
    if (who === "people") await session.change("sharing/unshare_file", { file: id });
    else {
      const result = dropboxTags(await session.change("sharing/remove_file_member_2", { file: id, member: member(who) }));
      if (result[0] !== "success") throw dropboxProblem(result);
    }
    return { path };
  }
  if (!item.sharedId) throw new DropboxRefusal("This folder is not shared with anyone itself.");
  const started = asRecord(await session.change(who === "people" ? "sharing/unshare_folder" : "sharing/remove_folder_member",
    { shared_folder_id: item.sharedId, leave_a_copy: false, ...(who === "people" ? {} : { member: member(who) }) }));
  if (started?.[".tag"] === "complete") return { path };
  return { path, ...(await session.finished("sharing/check_job_status", started?.async_job_id) ? {} : { pending: true }) };
}

/** Looks at every reviewed place again and makes the change only when nothing about it is different. */
export async function changeDropbox(session: DropboxSession, request: DropboxChangeRequest): Promise<DropboxChanged> {
  const live = await Promise.all(dropboxPaths(request).map(path => inspectDropbox(session, path)));
  const [item, destination] = live;
  if (!item || !isDeepStrictEqual(live, request.reviewed)) throw changed();
  const { path } = item;
  switch (request.op) {
    case "createFolder": return saved(await session.change("files/create_folder_v2", { path, autorename: false }), path);
    case "upload": return saved(await upload(session, request, item), path);
    case "restore": return saved(await session.change("files/restore", { path, rev: request.rev }), path);
    case "delete":
      await sameVersion(item, session.change("files/delete_v2", { path, ...(item.rev ? { parent_rev: item.rev } : {}) }));
      return { path };
    case "move": case "copy": {
      const to = destination!.path;
      return saved(await session.change(`files/${request.op}_v2`, { from_path: path, to_path: to, autorename: false }), to);
    }
  }
  if (!item.id) throw new Error("Dropbox has no file or folder at that path.");
  switch (request.op) {
    case "link": return link(session, request, item, item.id);
    case "invite": return invite(session, request, item, item.id);
    case "unshare": return unshare(session, request, item, item.id);
  }
}
