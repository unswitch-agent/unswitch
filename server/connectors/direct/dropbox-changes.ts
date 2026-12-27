// Adds, changes, shares and deletes in Dropbox. Each tool first looks at what is there and who can see it,
// shows that for review, and the broker checks it once more before it makes exactly that change.
import { createHash } from "node:crypto";
import path from "node:path";
import { arr, bool, obj, opt, str } from "@earendil-works/pi-schema";
import { MAX_EMAIL_ATTACHMENT_BYTES } from "../../../shared/connector-files.ts";
import { formatBytes } from "../../../shared/format.ts";
import type { ActionKind } from "../../../shared/types/policy-primitives.ts";
import { isPermissionRefusal } from "../../broker/protocol.ts";
import type { ToolContext, ToolSpec } from "../../core/tools.ts";
import { HOST_WRITE_TYPES, TEXT_MARKUP_TYPES } from "../../files/rules.mjs";
import { wrapUntrusted } from "../../security/untrusted-text.ts";
import { resolveAttachableArtifact, type AttachableArtifact } from "../../store/chat-files.ts";
import { user } from "../../store/db.ts";
import { buildSingleActionCard, folderAudienceField } from "../review-card.ts";
import { dropboxChangeRequest, dropboxFolder, dropboxPath, dropboxPaths, dropboxPerson, dropboxRequest, dropboxScopes, MAX_DROPBOX_PEOPLE,
  type DropboxChange, type DropboxChanged, type DropboxChangeRequest, type DropboxPlace, type DropboxRequest, type DropboxVersions } from "./dropbox-protocol.ts";
import { account, accountParameter, app, base, call, name, refuse, remember, type Args } from "./dropbox-tools.ts";
import { directChangeReads, directSources, reviewDirectAction, secretDisplayLabel, touchDirectUsed } from "./store.ts";

/** What was found before the review. `problem` explains why the change cannot go ahead. */
interface Reviewed { change: string; places?: DropboxPlace[]; version?: DropboxVersions["versions"][number]; problem?: string }

const required = (raw: unknown, what = "Choose a file or folder inside Dropbox.") => {
  const value = dropboxPath(raw);
  if (!value) throw new Error(what);
  return value;
};
const filePath = str({ description: "Path from a Dropbox listing or search, or one the user gave." });
const destination = str({ description: "New full path, including the name, such as /Invoices/2026/March.pdf. Missing folders are created." });
const shortName = (value: unknown) => path.posix.basename(String(value ?? "")) || "an item";

interface Content { sha256: string; bytes: number; read: () => Buffer; text?: string; file?: AttachableArtifact }

/** Text written here, or a file from this chat. A chat file keeps its format, so its ending has to stay the same. */
function content(args: Args, ctx: ToolContext): Content {
  const to = required(args.path, "Include the folder and the file name in the path.");
  const ending = path.posix.extname(to).slice(1).toLowerCase();
  if ((typeof args.text === "string") === (typeof args.file_id === "string")) throw new Error("Provide either text or the file_id of a file in this chat.");
  if (typeof args.text === "string") {
    if (!ending || (HOST_WRITE_TYPES.has(ending) && ![...TEXT_MARKUP_TYPES, "tsv"].includes(ending))) {
      throw new Error("Text can be saved as a text file, such as .md, .txt or .csv. Create any other format in this chat first and use its file_id.");
    }
    const bytes = Buffer.from(args.text);
    if (bytes.length > 2 * 1024 * 1024) throw new Error("Text is limited to 2 MiB for each file.");
    return { sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length, read: () => bytes, text: args.text };
  }
  const file = resolveAttachableArtifact(ctx.userId, ctx.chatId, args.file_id, user(ctx.userId).settings.locale, { allowConnectorFiles: true });
  if (file.bytes > MAX_EMAIL_ATTACHMENT_BYTES) throw new Error(`Files up to 20 MiB can be saved to Dropbox (this one is ${formatBytes(file.bytes)}).`);
  const kept = path.extname(file.name).slice(1).toLowerCase();
  if (ending !== kept) throw new Error(kept ? `Keep the .${kept} ending of this file.` : "This file has no ending, so save it without one.");
  return { sha256: file.sha256, bytes: file.bytes, read: file.readBytes, file };
}

type Finish = (request: DropboxChangeRequest, result: DropboxChanged) => { text: string; summary: string };
interface Definition {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, object>;
  kind: ActionKind;
  running: (args: Args) => string;
  /** Checks the arguments alone. `full` adds a file's bytes. */
  plan: (args: Args, ctx: ToolContext, full: boolean) => DropboxChange;
  /** What the card names and shows. */
  card: (request: DropboxChangeRequest, args: Args, found: { version?: Reviewed["version"]; file?: AttachableArtifact }) => { action: string; args: Args };
  finish: Finish;
}

const itemDetails = (item: DropboxPlace | undefined) => item?.kind !== "file" ? {} : {
  size: formatBytes(item.size ?? 0), ...(item.modified ? { last_changed: item.modified.slice(0, 10) } : {}),
};

/** Problems that are certain before anyone is asked. */
function blocked(request: DropboxChangeRequest, args: Args): string | undefined {
  const [item, to] = request.reviewed;
  const viewOnly = "The connected account can only view this part of Dropbox.";
  if (request.op === "createFolder" || request.op === "upload") {
    if (item?.kind === "folder") return request.op === "upload" ? "That path is a folder. Add a file name to it." : "That folder already exists.";
    if (item?.kind === "file") {
      if (request.op === "createFolder") return "A file already has that name.";
      if (item.onlineOnly) return "That file opens only in Dropbox, so it cannot be replaced here.";
      if (args.replace !== true) return "A file already exists at that path. Choose another name, or set replace when the user asked to replace it.";
    }
    return item?.readOnly && viewOnly;
  }
  if (request.op === "restore") return item?.kind === "folder" ? "A folder now has that name." : item?.readOnly && viewOnly;
  if (item?.kind === "none") return "Dropbox has no file or folder at that path. Check it with dropbox_list or dropbox_search.";
  if (request.op === "delete") return item?.readOnly && viewOnly;
  if (request.op === "move" || request.op === "copy") {
    if (item?.path.toLowerCase() === to?.path.toLowerCase()) return "Dropbox cannot change only the capital letters of a name. Choose a different name.";
    if (to?.path.toLowerCase().startsWith(item?.path.toLowerCase() + "/")) return "A folder cannot be placed inside itself.";
    if (to?.kind === "folder") return "The new path is an existing folder. Add the item’s name to it.";
    if (to?.kind === "file") return "A file already exists at the new path. Choose another name.";
    return (to?.readOnly || (request.op === "move" && item?.readOnly)) ? viewOnly : undefined;
  }
}

function changeTool(def: Definition): ToolSpec {
  const reviewedTarget = (ctx: ToolContext): Reviewed | undefined => ctx.reviewedTarget ? JSON.parse(ctx.reviewedTarget) : undefined;
  return {
    ...base, name: def.name, label: def.label, description: def.description,
    parameters: obj({ account: accountParameter, ...def.parameters }),
    running: def.running,
    sources: args => directSources(app, args.account, "single"),
    disclosurePayload: (args, ctx) => {
      const { account: _localSelector, ...payload } = args;
      try {
        const { file } = typeof args.file_id === "string" ? content(args, ctx) : {};
        return file ? { ...payload, attachments: [{ name: file.name, mimetype: file.mimetype, source: file.source,
          ...(file.inspectableText ? { content: file.inspectableText } : {}) }] } : payload;
      } catch { return payload; }
    },
    accountReads: (args, ctx) => directChangeReads(ctx.userId, app, def.name, args),
    targetReadsAccount: true,
    targetIdentity: async (args, ctx) => {
      const reviewed: Reviewed = { change: "" };
      try {
        const selected = account(args);
        const change = def.plan(args, ctx, false);
        reviewed.change = JSON.stringify([selected.id, selected.connectedAt, change]);
        const conn = user(ctx.userId).connections.find(c => c.app === app);
        // The review refuses these, so Dropbox does not need to hear about them.
        if (conn?.state !== "ready" || conn.access === "read") return JSON.stringify(reviewed);
        const look = lookups(selected, change);
        const [places, found] = await Promise.all([Promise.all(look.places.map(request => call<DropboxPlace>(request))),
          look.versions && call<DropboxVersions>(look.versions)]);
        reviewed.places = places;
        if (change.op === "restore") {
          reviewed.version = found?.versions.find(version => version.rev === change.rev);
          if (!reviewed.version) reviewed.problem = "Dropbox does not list that version. Choose one from dropbox_versions.";
        }
      } catch (err) {
        if (isPermissionRefusal(err)) throw err;
        reviewed.problem = err instanceof Error ? err.message : "Dropbox could not check this item.";
      }
      return JSON.stringify(reviewed);
    },
    review: (args, ctx) => {
      try {
        const selected = account(args);
        const reviewed = reviewedTarget(ctx);
        if (reviewed?.problem) return refuse(new Error(reviewed.problem), true);
        const file = typeof args.file_id === "string" ? content(args, ctx).file : undefined;
        const request = reviewed?.places && dropboxChangeRequest(selected, def.plan(args, ctx, false), reviewed.places);
        const problem = request && blocked(request, args);
        if (problem) return refuse(new Error(problem), true);
        const scopes = request ? dropboxScopes(request) : [];
        const { locale } = user(ctx.userId).settings;
        return reviewDirectAction(ctx.userId, app, def.kind, request && (() => {
          const { action, args: shown } = def.card(request, args, { version: reviewed.version, file });
          const card = buildSingleActionCard({ kind: def.kind, app, targetName: name, actionLabel: action, account: secretDisplayLabel(selected), args: shown,
            ...(file?.inspectableText ? { details: { ...shown, content: file.inspectableText } } : {}) }, locale);
          for (const { effect, target } of scopes) {
            if (effect === "changeShared" && target) card.fields.push(folderAudienceField(target, locale));
          }
          return card;
        }), {
          ...ctx, accountId: selected.id, sendsContent: true, opaqueContent: file?.opaque,
          // Someone else wrote a downloaded attachment, so passing it on always needs a person.
          forceAsk: file?.source === "connector",
          sensitive: scopes.length ? scopes : undefined,
        });
      } catch (err) { return refuse(err, true); }
    },
    run: async (args, ctx, signal) => {
      const selected = account(args);
      const request = dropboxChangeRequest(selected, def.plan(args, ctx, true), reviewedTarget(ctx)?.places ?? []);
      const result = await call<DropboxChanged>(request, signal);
      remember(selected, ctx, "path", result.path);
      touchDirectUsed(ctx.userId, app);
      const { text, summary } = def.finish(request, result);
      const complete = !result.pending && !result.failed?.length;
      return { text: wrapUntrusted(app, `${text} (${secretDisplayLabel(selected)})`, name), summary, confirmedAction: complete,
        privateEvidence: [secretDisplayLabel(selected), result.path, result.link?.url].filter(Boolean).join(" ") };
    },
  };
}

function lookups(selected: ReturnType<typeof account>, change: DropboxChange) {
  return {
    places: dropboxPaths(change).map(value => dropboxRequest(selected, { op: "inspect", path: value })),
    ...(change.op === "restore" ? { versions: dropboxRequest(selected, { op: "versions", path: change.path }) } : {}),
  };
}

const transfer = (op: "move" | "copy", label: string, description: string): Definition => ({
  name: "dropbox_" + op, label, description, kind: "write",
  parameters: { path: filePath, to: destination },
  running: args => `${op === "move" ? "Moving" : "Copying"} ${shortName(args.path)} in Dropbox`,
  plan: args => ({ op, path: required(args.path), to: required(args.to, "Include the folder and the name in the new path.") }),
  card: ({ reviewed: [item, to] }) => ({
    action: `${op === "copy" ? "Copy" : dropboxFolder(item!.path) === dropboxFolder(to!.path) ? "Rename" : "Move"} ${item!.kind === "folder" ? "folder and everything in it" : "file"}`,
    args: { path: item!.path, new_path: to!.path, ...itemDetails(item) },
  }),
  finish: ({ path: old }, { path: now }) => ({ text: `${op === "move" ? "Moved" : "Copied"} ${old} to ${now}`, summary: op === "move" ? "Moved in Dropbox" : "Copied in Dropbox" }),
});

const definitions: Definition[] = [
  {
    name: "dropbox_create_folder", label: "Create Dropbox folder", kind: "write",
    description: "Create a folder in Dropbox. Missing folders above it are created too.",
    parameters: { path: str({ description: "Full path of the new folder, such as /Invoices/2026." }) },
    running: args => `Creating ${shortName(args.path)} in Dropbox`,
    plan: args => ({ op: "createFolder", path: required(args.path) }),
    card: ({ reviewed: [item] }) => ({ action: "Create folder", args: { path: item!.path } }),
    finish: (_request, result) => ({ text: `Created the folder ${result.path}`, summary: "Created a Dropbox folder" }),
  },
  {
    name: "dropbox_save_file", label: "Save file to Dropbox", kind: "write",
    description: "Save a file to Dropbox: either complete text you provide (.md, .txt, .csv and other text files) or a file from this chat by its file_id (up to 20 MiB), including generated documents and downloaded attachments. To edit a text file, read it first, then save the complete new text with replace.",
    parameters: {
      path: str({ description: "Full path including the file name, such as /Notes/plan.md. Missing folders are created." }),
      text: opt(str({ description: "Complete text of the file. Omit when using file_id." })),
      file_id: opt(str({ description: "A file in this chat. Keep its ending in path." })),
      replace: opt(bool({ description: "Set to true only when the user wants the existing file replaced. Dropbox keeps the earlier version for a while." })),
    },
    running: args => `Saving ${shortName(args.path)} to Dropbox`,
    plan: (args, ctx, full) => {
      const { sha256, read } = content(args, ctx);
      return { op: "upload", path: required(args.path), data: full ? read().toString("base64") : "", sha256 };
    },
    card: ({ reviewed: [item] }, args, { file }) => ({
      action: item!.kind === "file" ? "Replace file" : "Save new file",
      args: { path: item!.path, ...(file ? { file: `${file.name} (${formatBytes(file.bytes)}, ${file.sourceLabel})` } : { text: args.text }),
        ...(item!.kind === "file" ? { replaces: Object.values(itemDetails(item)).join(", ") } : {}) },
    }),
    finish: ({ reviewed: [item] }, result) => ({ text: `${item?.kind === "file" ? "Replaced" : "Saved"} ${result.path}`, summary: "Saved to Dropbox" }),
  },
  transfer("move", "Move or rename in Dropbox", "Move or rename a Dropbox file or folder. A folder moves with everything in it. Nothing at the new path is replaced."),
  transfer("copy", "Copy in Dropbox", "Copy a Dropbox file or folder with everything in it. Nothing at the new path is replaced."),
  {
    name: "dropbox_delete", label: "Delete from Dropbox", kind: "delete",
    description: "Delete a Dropbox file, or a folder with everything in it. Dropbox keeps deleted files for a limited time (30 days or more, depending on the plan). Files can be restored with dropbox_restore, whole folders only in Dropbox. Permanent deletion is not available here.",
    parameters: { path: filePath },
    running: args => `Deleting ${shortName(args.path)} from Dropbox`,
    plan: args => ({ op: "delete", path: required(args.path) }),
    card: ({ reviewed: [item] }) => ({
      action: item!.kind === "file" ? "Delete file" : item!.sharedId ? "Delete shared folder and everything in it" : "Delete folder and everything in it",
      args: { path: item!.path, ...itemDetails(item), ...(item!.sharedIn ? { shared_folder: item!.sharedIn } : {}) },
    }),
    finish: (_request, result) => ({ text: `Deleted ${result.path}. Dropbox keeps it among its deleted files for a limited time.`, summary: "Deleted from Dropbox" }),
  },
  {
    name: "dropbox_restore", label: "Restore Dropbox file", kind: "write",
    description: "Bring back a deleted Dropbox file, or return a file to an earlier version. Get rev from dropbox_versions. The current version stays in the file’s history.",
    parameters: { path: filePath, rev: str({ description: "Version from dropbox_versions." }) },
    running: args => `Restoring ${shortName(args.path)} in Dropbox`,
    plan: args => ({ op: "restore", path: required(args.path), rev: String(args.rev ?? "").trim() }),
    card: ({ reviewed: [item] }, _args, { version }) => ({
      action: item!.kind === "file" ? "Return file to an earlier version" : "Restore deleted file",
      args: { path: item!.path, version_from: version?.modified, size: formatBytes(version?.size ?? 0) },
    }),
    finish: (_request, result) => ({ text: `Restored ${result.path}`, summary: "Restored in Dropbox" }),
  },
  {
    name: "dropbox_share", label: "Share from Dropbox", kind: "share",
    description: `Share a Dropbox file or folder, either by inviting people by email (up to ${MAX_DROPBOX_PEOPLE}) or by creating a link. Sharing a folder gives access to everything in it, now and later. Edit links depend on the item and the Dropbox plan.`,
    parameters: {
      path: filePath,
      people: opt(arr(str({ description: "Email address the user gave." }))),
      link: opt(str({ description: "anyone (no sign-in needed) or team (only members of the user’s Dropbox team). Omit when inviting people." })),
      access: opt(str({ description: "view (default) or edit." })),
      message: opt(str({ description: "Optional note in the invitation, up to 1,000 characters." })),
    },
    running: args => `Sharing ${shortName(args.path)} from Dropbox`,
    plan: args => {
      const access = args.access === undefined ? "view" : args.access;
      if (access !== "view" && access !== "edit") throw new Error("Choose view or edit access.");
      const item = required(args.path);
      if ((args.link === undefined) === (args.people === undefined)) throw new Error("Either invite people or create a link.");
      if (args.link !== undefined) {
        if (args.link !== "anyone" && args.link !== "team") throw new Error("Choose a link for anyone or for the team.");
        if (args.message !== undefined) throw new Error("Only invitations can carry a message.");
        return { op: "link", path: item, access, audience: args.link === "anyone" ? "public" : "team" };
      }
      const people = Array.isArray(args.people) ? [...new Set(args.people.map(dropboxPerson))] : [];
      const message = typeof args.message === "string" && args.message.trim() ? { message: args.message.trim() } : {};
      return { op: "invite", path: item, access, people, ...message };
    },
    card: request => {
      const [item] = request.reviewed;
      const what = item!.kind === "folder" ? "folder and everything in it" : "file";
      const shown = { path: item!.path };
      if (request.op === "link") return { action: `Create a link to this ${what}`,
        args: { ...shown, link: request.audience === "public" ? "Anyone with the link" : "Members of the Dropbox team with the link", access: request.access } };
      if (request.op !== "invite") throw new Error("Choose how to share this item.");
      return { action: `Share this ${what}`, args: { ...shown, people: request.people.join(", "), access: request.access, ...(request.message ? { message: request.message } : {}) } };
    },
    finish: (request, { path: item, link, failed = [] }) => {
      if (link) {
        const audience = { public: "anyone with it", team: "members of the Dropbox team", limited: "only people Dropbox already lets in" }[link.audience];
        // An item keeps the link it already has, and that one can have a password or an end date.
        const limits = (link.password ? ". It has a password, which they need too" : "") + (link.expires ? ". It ends on " + link.expires.slice(0, 10) : "");
        return { text: `Link to ${item}: ${link.url}\nIt opens for ${audience}, with ${link.access === "unknown" ? "the access Dropbox chose" : link.access + " access"}${limits}`, summary: "Created a Dropbox link" };
      }
      const invited = request.op === "invite" ? request.people.filter(person => !failed.some(row => row.person === person)) : [];
      return { text: [`${invited.length ? `Shared ${item} with ${invited.join(", ")}` : `${item} was not shared`}`,
        ...failed.map(row => `Not shared with ${row.person}: ${row.reason}`)].join("\n"),
      summary: failed.length ? "Dropbox did not invite everyone" : "Shared from Dropbox" };
    },
  },
  {
    name: "dropbox_stop_sharing", label: "Stop sharing in Dropbox", kind: "write",
    description: "Remove one person, everyone who was invited, or every link from a Dropbox file or folder. Check dropbox_sharing first. Access that comes from a shared folder above it stays.",
    parameters: { path: filePath, who: str({ description: "One email address, people (everyone invited) or links (every link to the item)." }) },
    running: args => `Changing who can open ${shortName(args.path)} in Dropbox`,
    plan: args => ({ op: "unshare", path: required(args.path), who: args.who === "people" || args.who === "links" ? args.who : dropboxPerson(args.who) }),
    card: request => {
      const who = "who" in request ? request.who : "";
      return { action: who === "links" ? "Remove every link" : who === "people" ? "Stop sharing with everyone who was invited" : "Remove one person’s access",
        args: { path: request.reviewed[0]!.path, ...(who.includes("@") ? { person_email: who } : {}) } };
    },
    finish: (request, result) => {
      const who = "who" in request ? request.who : "";
      const done = who === "links" ? `Removed ${result.removed === 1 ? "the link" : `${result.removed} links`} to ${result.path}`
        : who === "people" ? `${result.path} is no longer shared with the people who were invited` : `Removed ${who} from ${result.path}`;
      return result.pending ? { text: `Dropbox is still changing who can open ${result.path}. Check dropbox_sharing in a moment.`, summary: "Dropbox is still working" }
        : { text: done, summary: "Changed Dropbox sharing" };
    },
  },
];

/** The requests a change may make: looking first, then the one reviewed change. */
export function plannedChange(tool: string, args: Args, ctx: ToolContext, lookup: boolean): DropboxRequest[] | undefined {
  const def = definitions.find(row => row.name === tool);
  if (!def) return;
  if (!lookup) {
    const reviewed: Reviewed | undefined = ctx.reviewedTarget ? JSON.parse(ctx.reviewedTarget) : undefined;
    return [dropboxChangeRequest(account(args), def.plan(args, ctx, true), reviewed?.places ?? [])];
  }
  try {
    const { places, versions } = lookups(account(args), def.plan(args, ctx, false));
    return [...places, ...(versions ? [versions] : [])];
  } catch {
    // The review explains invalid arguments. Without a plan nothing can be asked from Dropbox.
    return [];
  }
}

export const buildDropboxChangeTools = (): ToolSpec[] => definitions.map(changeTool);
