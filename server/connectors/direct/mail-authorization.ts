import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { parseSafeRecipients } from "../../../shared/mail-address.ts";
import { isRecord } from "../../../shared/record.ts";
import { mailEffect, type DirectAuthorization } from "../../broker/direct-effect.ts";
import { MAIL_PROFILES, parseReadUids, validateMailHeaderValue, validateMessageId, type DirectMailAppId } from "./mail-rules.ts";
import { resolveDirectAccounts, type DirectAccountSecret } from "./store.ts";

type Args = Record<string, unknown>;
const mismatch = () => new Error("The mail request does not match the reviewed operation.");

export function messageIdentity(account: DirectAccountSecret, args: Args) {
  return JSON.stringify([account.id, account.connectedAt, account.email, args.folder ?? "INBOX", args.uid_validity, args.uid]);
}

export function placementQuery(op: "draft" | "update" | "delete", args: Args) {
  if (op === "delete" && args.permanently_delete === true) return;
  const action = op === "draft" ? "draft" : op === "delete" ? "trash" : String(args.action).trim().toLowerCase();
  if (op === "update" && action !== "archive" && action !== "move") return;
  return { action, destination_folder: args.destination_folder };
}

/** What a message says and who it is for. The same for one that is sent and one that is kept as a draft. */
export function submissionContent(args: Args) {
  return {
    to: parseSafeRecipients(args.to, "to", true),
    cc: args.cc ? parseSafeRecipients(args.cc, "cc") : [],
    bcc: args.bcc ? parseSafeRecipients(args.bcc, "bcc") : [],
    subject: validateMailHeaderValue(String(args.subject ?? ""), "subject"),
    body: String(args.body ?? ""),
    in_reply_to: validateMessageId(args.in_reply_to),
  };
}

export function sendFileIds(args: Args) {
  const additional = args.additional_file_ids;
  if (additional !== undefined && !Array.isArray(additional)) throw new Error("Provide additional_file_ids as a list of file IDs.");
  const ids = [...new Set([...(args.file_id !== undefined ? [args.file_id] : []), ...(additional ?? [])])];
  if (ids.length > 10) throw new Error("Choose up to ten email attachments.");
  return ids;
}

function reviewedFiles(target: unknown, account: DirectAccountSecret) {
  if (!Array.isArray(target) || target.length !== 3 || target[0] !== account.id || target[1] !== account.connectedAt ||
      !Array.isArray(target[2]) || !target[2].every(isRecord)) throw mismatch();
  return target[2];
}

/** A draft without files names none, so its target reads the same as before files could go along. */
function draftFiles(target: unknown) {
  const files = isRecord(target) ? target.files ?? [] : undefined;
  if (!Array.isArray(files) || !files.every(isRecord)) throw mismatch();
  return files;
}

function submission(args: Args, files: Args[], attachments: unknown) {
  const ids = sendFileIds(args);
  if (ids.length !== files.length) throw mismatch();
  if (!files.length) return submissionContent(args);
  if (!Array.isArray(attachments) || attachments.length !== files.length) throw mismatch();
  const checked = files.map((file, index) => {
    const contentBase64 = attachments[index]?.contentBase64;
    if (file.file_id !== ids[index] || typeof contentBase64 !== "string" || typeof file.bytes !== "number" ||
        contentBase64.length !== 4 * Math.ceil(file.bytes / 3)) throw mismatch();
    const bytes = Buffer.from(contentBase64, "base64");
    if (bytes.length !== file.bytes || bytes.toString("base64") !== contentBase64 ||
        createHash("sha256").update(bytes).digest("hex") !== file.sha256) throw mismatch();
    return { filename: file.name, contentType: file.mimetype, contentBase64, sha256: file.sha256 };
  });
  return { ...submissionContent(args), attachments: checked };
}

// Optional undefined fields disappear when the broker request is serialized.
const fields = (value: Args) => Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined));

/** Derive the allowed request from the reviewed tool and its target. Discovery
 * has a separate scope and can only resolve the destination for an upcoming change. */
export function mailAuthorization(app: DirectMailAppId, tool: string, args: Args, target: string | undefined,
  lookup: boolean, deliveryEffectId?: string): DirectAuthorization {
  const profile = MAIL_PROFILES[app];
  const prefix = profile.prefix + "_";
  const name = tool.startsWith(prefix) ? tool.slice(prefix.length) : "";
  const accounts = resolveDirectAccounts(app, profile.name, args.account, { requireSingle: name !== "list_folders" && name !== "search" });
  const used = new Set<string>();
  return (method, params) => {
    const account = accounts.find(a => a.id === params.accountId && a.connectedAt === params.connectedAt);
    // `kept`: the answer is on this computer already, and only the permission to use it is asked for.
    const { args: payload, kept, ...envelope } = params;
    if (method !== "direct.mailOp" || !account || !isRecord(payload) || kept !== undefined && (kept !== true || name !== "search" && name !== "read")) throw mismatch();
    const permit = (op: string, expected: Args) => {
      if (!isDeepStrictEqual(envelope, { app, accountId: account.id, connectedAt: account.connectedAt, op }) ||
          !isDeepStrictEqual(fields(payload), fields(expected))) throw mismatch();
      const key = op === "attachment" ? JSON.stringify([account.id, expected.folder, expected.uid_validity, expected.uid, expected.part]) : account.id + (kept ? " kept" : "");
      if (used.has(key)) throw mismatch();
      used.add(key);
      return mailEffect(op, expected);
    };
    const reviewed: unknown = target && JSON.parse(target);
    if (name === "draft" || name === "update_message" || name === "delete_message") {
      const op = name === "draft" ? "draft" : name === "update_message" ? "update" : "delete";
      const query = placementQuery(op, args);
      if (lookup) {
        if (!query) throw mismatch();
        return permit("placement", query);
      }
      const identity = messageIdentity(account, args);
      const placement = isRecord(reviewed) && reviewed.placement;
      if (query) {
        if (!isRecord(reviewed) || reviewed.identity !== identity || !isRecord(placement) || !placement.folder ||
            (placement.kind !== "delete" && placement.kind !== "share")) throw mismatch();
      } else if (target !== identity) throw mismatch();
      const content = op === "draft" ? submission(args, draftFiles(reviewed), payload.attachments) : args;
      return permit(op, { ...content, reviewedPlacement: query ? placement : undefined });
    }
    if (lookup) throw mismatch();
    switch (name) {
      case "list_folders": return permit("listFolders", {});
      case "search": return permit("search", args);
      case "read": {
        const folder = typeof args.folder === "string" && args.folder.trim() || "INBOX";
        const uids = parseReadUids(args);
        return uids.length === 1
          ? permit("read", { folder, uid: uids[0], uid_validity: args.uid_validity })
          : permit("readBatch", { folder, uids, uid_validity: args.uid_validity });
      }
      case "download_attachment": return permit("attachment", { folder: String(args.folder || "INBOX"),
        uid: args.uid, uid_validity: args.uid_validity, part: args.part });
      case "read_attachments": {
        const files = reviewedFiles(reviewed, account);
        const folder = typeof args.folder === "string" ? args.folder : "INBOX";
        if (!Array.isArray(args.files) || args.files.length !== files.length) throw mismatch();
        for (const [index, file] of args.files.entries()) {
          if (!isRecord(file)) throw mismatch();
          const selection = { folder, uid: file.uid, uid_validity: file.uid_validity, part: file.part };
          const part = files[index];
          if (part && Object.entries(selection).every(([k, v]) => part[k] === v) && isDeepStrictEqual(payload, selection))
            return permit("attachment", selection);
        }
        throw mismatch();
      }
      case "send": return permit("send", {
        ...submission(args, reviewedFiles(reviewed, account), payload.attachments),
        ...(deliveryEffectId ? { deliveryEffectId } : {}),
      });
      default: throw mismatch();
    }
  };
}
