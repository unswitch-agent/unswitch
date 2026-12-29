// Mail for the Inbox page. Each step is a single request with a check that allows no other, and looking at a message never
// marks it as read. The person's own changes are planned in server/broker/page-changes.ts, where the vault finds the same plan.
import { isDeepStrictEqual } from "node:util";
import type { MailPlace } from "../../../shared/page-changes.ts";
import { getBrokerClient } from "../../broker/client.ts";
import { mailEffect, type DirectAuthorization } from "../../broker/direct-effect.ts";
import type { downloadMailPart, ListedMail, ReadMailBodyResult } from "../../broker/direct-mail-transport.ts";
import type { DownloadedMail, FolderOverview } from "../../broker/mail-download.ts";
import type { MailRequest } from "../../broker/page-changes.ts";
import type { MailPlacement } from "./imap-operations.ts";
import { type DirectMailAppId, mailMark } from "./mail-rules.ts";
import { explainMailError } from "./mail.ts";
import type { DirectAccountSecret } from "./store.ts";

const method = "direct.mailOp";
type Place = Exclude<MailPlace, { id: string }>;

function request<T>(app: DirectMailAppId, request: { op: string; args: Record<string, unknown> } & Record<string, unknown>) {
  let used = false;
  const authorize: DirectAuthorization = (name, params) => {
    if (used || name !== method || !isDeepStrictEqual(request, params)) throw new Error("The mail request does not match this page.");
    used = true;
    return mailEffect(request.op, request.args);
  };
  const read = async () => {
    try { return await getBrokerClient().call<T>(method, request); }
    catch (err) { throw explainMailError(app, err); }
  };
  return { authorize, read };
}

const once = <T>(app: DirectMailAppId, account: DirectAccountSecret, op: string, args: Record<string, unknown>) =>
  request<T>(app, { app, accountId: account.id, connectedAt: account.connectedAt, op, args });
const at = ({ folder, uid, uidValidity }: Place) => ({ folder, uid, uid_validity: uidValidity });

/**
 * The newest messages of a folder, or the newest that hold every one of these words, or the one with this ID. Each comes
 * with its first words, except the ones the page `knows` those of.
 */
export const newestMail = (app: DirectMailAppId, account: DirectAccountSecret, limit: number, folder: string, knows: Parameters<typeof mailMark>[0][], { words, messageId }: { words?: string[]; messageId?: string } = {}) =>
  once<ListedMail[]>(app, account, "search", { folder, limit, ...(words ? { words } : {}), ...(messageId ? { message_id: messageId } : {}), previews_except: knows.map(mailMark) });

export const oneMessage = (app: DirectMailAppId, account: DirectAccountSecret, place: Place) =>
  once<ReadMailBodyResult>(app, account, "read", at(place));

/** Which messages the folders hold. `known`: how a folder was the last time, so one that is the same costs next to nothing. */
export const mailOverview = (app: DirectMailAppId, account: DirectAccountSecret, folders: { folder: string; known?: string }[], limit: number) =>
  once<FolderOverview[]>(app, account, "overview", { folders, limit });

/** Many messages of one folder, to be kept on this computer. */
export const mailDownload = (app: DirectMailAppId, account: DirectAccountSecret, folder: string, uidValidity: string, uids: number[]) =>
  once<{ found: DownloadedMail[]; gone: number[] }>(app, account, "download", { folder, uid_validity: uidValidity, uids });

export const oneFile = (app: DirectMailAppId, account: DirectAccountSecret, place: Place, part: string) =>
  once<Awaited<ReturnType<typeof downloadMailPart>>>(app, account, "attachment", { ...at(place), part });

export const mailFolders = (app: DirectMailAppId, account: DirectAccountSecret) =>
  once<{ path: string; specialUse?: string; unseen?: number; messages?: number }[]>(app, account, "listFolders", {});

/** Which folder a message would go to. The vault finds it again and compares before it moves anything. */
export const placementOf = (app: DirectMailAppId, account: DirectAccountSecret, action: string, to?: string) =>
  once<MailPlacement>(app, account, "placement", { action, ...(to === undefined ? {} : { destination_folder: to }) });

/** Carries out a planned change exactly as it is. */
export function plannedMail<T>(app: DirectMailAppId, plan: MailRequest, placement?: MailPlacement) {
  return request<T>(app, { ...plan, args: { ...plan.args, ...(placement ? { reviewedPlacement: placement } : {}) } });
}
