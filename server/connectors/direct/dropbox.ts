// Browses, searches and reads Dropbox. The broker holds the sign-in.
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { arr, bool, int, obj, opt, str } from "@earendil-works/pi-schema";
import { formatBytes } from "../../../shared/format.ts";
import type { DirectAuthorization } from "../../broker/direct-effect.ts";
import { isPermissionRefusal } from "../../broker/protocol.ts";
import { readRoom, startPosition } from "../../core/read-budget.ts";
import type { ToolContext, ToolSpec } from "../../core/tools.ts";
import { ocrFallback, onlineOcrParameter, ReadFailure, readTemporaryFiles, startAtParameter } from "../../documents/attachment.ts";
import { wrapUntrusted } from "../../security/untrusted-text.ts";
import { user } from "../../store/db.ts";
import { buildDropboxChangeTools, plannedChange } from "./dropbox-changes.ts";
import { dropboxEffect, dropboxPath, dropboxRequest, type DropboxEntry, type DropboxPage, type DropboxRequest, type DropboxSharing, type DropboxVersions } from "./dropbox-protocol.ts";
import { account, accountParameter, app, base, call, name, refuse, remember, rpc, wasListed, type Args } from "./dropbox-tools.ts";
import { directAccountReads, directSources, reviewDirectAction, secretDisplayLabel, touchDirectUsed, type DirectAccountSecret } from "./store.ts";

const mismatch = () => new Error("The Dropbox request differs from the reviewed one.");

function listRequest(args: Args, ctx: ToolContext) {
  const selected = account(args);
  const cursor = typeof args.cursor === "string" && args.cursor ? args.cursor : undefined;
  const deleted = cursor ? wasListed(selected, ctx, "deleted-cursor", cursor) : args.deleted === true;
  if (cursor && !deleted && !wasListed(selected, ctx, "cursor", cursor)) throw new Error("Use the cursor from the last Dropbox listing in this chat, or browse again without one.");
  return dropboxRequest(selected, { op: "list", path: dropboxPath(args.path), ...(cursor ? { cursor } : {}), ...(deleted ? { deleted } : {}) });
}

const searchRequest = (args: Args) => dropboxRequest(account(args),
  { op: "search", query: typeof args.query === "string" ? args.query.trim() : "", path: dropboxPath(args.folder) });

function readRequests(args: Args) {
  const selected = account(args);
  if (!Array.isArray(args.paths) || !args.paths.length || args.paths.length > 10) throw new Error("Choose one to ten Dropbox files.");
  const requests = args.paths.map(file => ({ ...dropboxRequest(selected, { op: "read", path: dropboxPath(file) }) }));
  if (new Set(requests.map(request => request.path.toLowerCase())).size !== requests.length) throw new Error("Choose each file only once.");
  return requests;
}

const itemRequest = (op: "versions" | "sharing", args: Args) => dropboxRequest(account(args), { op, path: dropboxPath(args.path) });

const planned: Record<string, (args: Args, ctx: ToolContext) => DropboxRequest[]> = {
  dropbox_list: (args, ctx) => [listRequest(args, ctx)],
  dropbox_search: args => [searchRequest(args)],
  dropbox_read: args => readRequests(args),
  dropbox_versions: args => [itemRequest("versions", args)],
  dropbox_sharing: args => [itemRequest("sharing", args)],
};

/** Each request can run once. A file in an unsupported format is skipped, so requests may leave gaps. */
export function dropboxAuthorization(tool: string, args: Args, ctx: ToolContext, lookup = false): DirectAuthorization {
  const plan = plannedChange(tool, args, ctx, lookup) ?? planned[tool]?.(args, ctx) ?? [];
  return (method, params) => {
    const index = plan.findIndex(request => isDeepStrictEqual(request, params));
    if (method !== rpc || index < 0) throw mismatch();
    plan.splice(index, 1);
    return dropboxEffect(params);
  };
}

/** The account and the text Dropbox does not have yet: a search, or a path it did not list in this chat. */
function outgoing(tool: string, args: Args, ctx: ToolContext) {
  const selected = account(args);
  const requests = planned[tool]?.(args, ctx) ?? [];
  const query = requests[0]?.op === "search" ? requests[0].query : undefined;
  const paths = requests.flatMap(request => request.path && !wasListed(selected, ctx, "path", request.path) ? [request.path] : []);
  return { accountId: selected.id, searchArgs: {
    ...(query ? { query } : {}),
    ...(paths.length === 1 ? { path: paths[0] } : paths.length ? { paths } : {}),
  } };
}
function describe(entry: DropboxEntry) {
  const details = entry.kind !== "file" ? [entry.kind] : [
    entry.onlineOnly ? "opens only in Dropbox" : formatBytes(entry.size ?? 0),
    ...(entry.modified ? ["changed " + entry.modified.slice(0, 10)] : []),
  ];
  return `- ${entry.name} | ${details.join(" | ")} | path: ${entry.path}`;
}

function pageResult(selected: DirectAccountSecret, ctx: ToolContext, page: DropboxPage, heading: string, empty: string, more: string, deleted = false) {
  const entries = [...page.entries].sort((a, b) => Number(b.kind === "folder") - Number(a.kind === "folder"));
  for (const entry of entries) remember(selected, ctx, "path", entry.path);
  if (page.cursor) remember(selected, ctx, deleted ? "deleted-cursor" : "cursor", page.cursor);
  touchDirectUsed(ctx.userId, app);
  const items = entries.length === 1 ? "1 item" : entries.length + " items";
  return {
    text: wrapUntrusted(app, [
      `${heading} (${secretDisplayLabel(selected)})`,
      ...(entries.length ? entries.map(describe) : [empty]),
      ...(page.omitted ? [`${page.omitted} more could not be shown because Dropbox gives them no folder here.`] : []),
      ...(page.more ? [more] : []),
    ].join("\n"), name),
    citationKeys: entries.map(entry => JSON.stringify([app, selected.id, entry.path])),
    summary: `Found ${items} in Dropbox`,
  };
}

export function buildDropboxTools(): ToolSpec[] {
  return [
    {
      ...base, name: "dropbox_list", label: "Browse Dropbox",
      description: "List the files and folders directly inside a Dropbox folder, including shared and team folders. Omit path for the top level. Returns paths for dropbox_read.",
      parameters: obj({ account: accountParameter,
        path: opt(str({ description: "Folder path, such as /Documents/Invoices. Omit for the top level." })),
        deleted: opt(bool({ description: "Set to true to list only deleted items, to restore one." })),
        cursor: opt(str({ description: "Copy the cursor from the last listing of this folder to see more." })) }),
      running: args => `Looking in Dropbox${typeof args.path === "string" && args.path ? ` (${path.posix.basename(args.path)})` : ""}`,
      sources: args => directSources(app, args.account, "single"),
      accountReads: args => directAccountReads(app, "Browse folders", args, "single"),
      review: (args, ctx) => {
        try {
          return reviewDirectAction(ctx.userId, app, null, undefined, { ...ctx, ...outgoing("dropbox_list", args, ctx) });
        } catch (err) { return refuse(err); }
      },
      run: async (args, ctx, signal) => {
        const request = listRequest(args, ctx);
        const page = await call<DropboxPage>(request, signal);
        const deleted = "deleted" in request;
        return pageResult(account(args), ctx, page, (deleted ? "Deleted from Dropbox folder " : "Dropbox folder ") + (request.path || "/"),
          deleted ? "Nothing deleted is listed here." : "This folder is empty.",
          `There is more in this folder. To continue, browse it again with cursor=${page.cursor}`, deleted);
      },
    },
    {
      ...base, name: "dropbox_search", label: "Search Dropbox",
      description: "Search Dropbox for files and folders by name and, where Dropbox indexes it, by content. Very recent changes may be missing. Returns up to 50 paths for dropbox_read.",
      parameters: obj({ account: accountParameter,
        query: str({ description: "Words to look for, up to 200 characters." }),
        folder: opt(str({ description: "Only search inside this folder path." })) }),
      running: args => `Searching Dropbox for “${String(args.query ?? "").trim().slice(0, 40)}”`,
      sources: args => directSources(app, args.account, "single"),
      accountReads: args => directAccountReads(app, "Search files", args, "single"),
      review: (args, ctx) => {
        try {
          return reviewDirectAction(ctx.userId, app, null, undefined, { ...ctx, ...outgoing("dropbox_search", args, ctx) });
        } catch (err) { return refuse(err); }
      },
      run: async (args, ctx, signal) => {
        const page = await call<DropboxPage>(searchRequest(args), signal);
        return pageResult(account(args), ctx, page, "Dropbox search", "Nothing matched in Dropbox.",
          "Only the best matches are shown. Search with more specific words or inside one folder to narrow them.");
      },
    },
    {
      ...base, name: "dropbox_read", label: "Read Dropbox files",
      description: "Read up to ten Dropbox files without keeping a copy (PDF, Word, Excel, PowerPoint, text, JPEG/PNG OCR, up to 20 MiB each). Paper and Google files open only in Dropbox.",
      parameters: obj({ account: accountParameter,
        paths: arr(str({ description: "File path from dropbox_list or dropbox_search, or one the user gave." })),
        start_page: opt(int()), end_page: opt(int()), start_at: startAtParameter, online_ocr: onlineOcrParameter }),
      scheduledScopes: () => [app, "documents"],
      running: args => Array.isArray(args.paths) && args.paths.length === 1 ? `Reading ${path.posix.basename(String(args.paths[0]))} from Dropbox` : "Reading Dropbox files",
      sources: args => directSources(app, args.account, "single"),
      targetIdentity: args => JSON.stringify(readRequests(args)),
      accountReads: args => directAccountReads(app, "Read files", args, "single"),
      review: (args, ctx) => {
        try {
          return reviewDirectAction(ctx.userId, app, null, undefined, { ...ctx, ...outgoing("dropbox_read", args, ctx) });
        } catch (err) { return refuse(err); }
      },
      run: async (args, ctx, signal) => {
        const current = () => JSON.stringify(readRequests(args)) === ctx.reviewedTarget;
        if (!current()) throw mismatch();
        const files = readRequests(args).map(request => ({ name: path.posix.basename(request.path), request }));
        const result = await readTemporaryFiles(files, async file => {
          try {
            return Buffer.from((await call<{ data: string }>(file.request, signal)).data, "base64");
          } catch (err) {
            if (isPermissionRefusal(err)) throw err;
            // The broker words every Dropbox refusal itself, without repeating Dropbox's reply.
            throw new ReadFailure(err instanceof Error ? err.message : "Dropbox could not open this file.");
          }
        }, { startPage: args.start_page, endPage: args.end_page, startAt: startPosition(args.start_at), maxChars: readRoom(ctx) }, signal,
        ctx.scheduled ? file => JSON.stringify([app, file.request.accountId, file.request.path]) : undefined,
        ocrFallback(ctx, args.online_ocr, current));
        if (!result.isError) touchDirectUsed(ctx.userId, app);
        return result;
      },
    },
    {
      ...base, name: "dropbox_versions", label: "Dropbox file versions",
      description: "List up to 20 earlier versions of a Dropbox file, also after it was deleted. Returns the rev that dropbox_restore needs.",
      parameters: obj({ account: accountParameter, path: str({ description: "File path, also of a deleted file." }) }),
      running: args => `Checking versions of ${path.posix.basename(String(args.path ?? ""))}`,
      sources: args => directSources(app, args.account, "single"),
      accountReads: args => directAccountReads(app, "List file versions", args, "single"),
      review: (args, ctx) => {
        try {
          return reviewDirectAction(ctx.userId, app, null, undefined, { ...ctx, ...outgoing("dropbox_versions", args, ctx) });
        } catch (err) { return refuse(err); }
      },
      run: async (args, ctx, signal) => {
        const request = itemRequest("versions", args);
        const { deleted, more, versions } = await call<DropboxVersions>(request, signal);
        touchDirectUsed(ctx.userId, app);
        return { text: wrapUntrusted(app, [
          `${request.path} (${secretDisplayLabel(account(args))})${deleted ? " was deleted" : ""}`,
          ...versions.map((version, index) => `- ${version.modified} | ${formatBytes(version.size)} | rev: ${version.rev}${!deleted && !index ? " | current" : ""}`),
          ...(versions.length ? [] : ["Dropbox keeps no version of this file."]),
          ...(more ? ["Dropbox keeps older versions too."] : []),
        ].join("\n"), name), summary: "Checked file versions in Dropbox" };
      },
    },
    {
      ...base, name: "dropbox_sharing", label: "Dropbox sharing",
      description: "Show the links to a Dropbox file or folder and the people who can open it.",
      parameters: obj({ account: accountParameter, path: str({ description: "Path from a Dropbox listing or search, or one the user gave." }) }),
      running: args => `Checking who can open ${path.posix.basename(String(args.path ?? ""))}`,
      sources: args => directSources(app, args.account, "single"),
      accountReads: args => directAccountReads(app, "Check sharing", args, "single"),
      review: (args, ctx) => {
        try {
          return reviewDirectAction(ctx.userId, app, null, undefined, { ...ctx, ...outgoing("dropbox_sharing", args, ctx) });
        } catch (err) { return refuse(err); }
      },
      run: async (args, ctx, signal) => {
        const { path: item, sharedIn, links, people, more } = await call<DropboxSharing>(itemRequest("sharing", args), signal);
        touchDirectUsed(ctx.userId, app);
        const audience = { public: "anyone with the link", team: "the Dropbox team", limited: "only some people" };
        return { text: wrapUntrusted(app, [
          `${item} (${secretDisplayLabel(account(args))})`,
          ...(sharedIn ? [`It is in the shared folder ${sharedIn}, so everyone with access to that folder can see it.`] : []),
          ...links.map(link => `- Link for ${audience[link.audience]}, ${link.access} access${link.password ? ", with a password" : ""}${link.expires ? ", until " + link.expires.slice(0, 10) : ""}: ${link.url}`),
          ...people.map(person => `- ${[person.name, person.email !== person.name && person.email, person.access, person.group && "group", person.invited && "has not joined yet", person.inherited && "through a folder above"].filter(Boolean).join(" | ")}`),
          ...(more ? ["Dropbox lists more people than are shown here."] : []),
          ...(sharedIn || links.length || people.length ? [] : ["Only this account can open it."]),
        ].join("\n"), name), summary: "Checked sharing in Dropbox" };
      },
    },
    ...buildDropboxChangeTools(),
  ];
}

export function readyDropboxTools(userId: string): ToolSpec[] {
  return user(userId).connections.find(conn => conn.app === app)?.state === "ready" ? buildDropboxTools() : [];
}
