// What the person does with mail on the Inbox page: mark, archive, delete, move and send. The vault lets each of these
// through once, because the person's click named it. See server/broker/page-changes.ts.
import { afterChange, changesInbox, type MailAnswer, mailRef, type MailChange, type OutgoingFile, type OutgoingMail } from "../../shared/page-changes.ts";
import { isMailApp, type PageAccount } from "../../shared/pages.ts";
import type { MailPlacement, MovedMail } from "../connectors/direct/imap-operations.ts";
import { placementOf, plannedMail } from "../connectors/direct/mail-page.ts";
import type { Submitted } from "../broker/mail-submission.ts";
import { hostedFilePlan, hostedMailCalls, hostedSendCall, type MailRequest, mailRequests, sendRequest } from "../broker/page-changes.ts";
import { getBrokerClient } from "../broker/client.ts";
import { user } from "../store/db.ts";
import { hostedChange, hostedFiles } from "./hosted.ts";
import { secretOf } from "./inbox.ts";
import { followInLists } from "./mail-store.ts";
import { forgetOutgoing, outgoing } from "./outgoing-files.ts";
import { PageError } from "./page-error.ts";
import { type Change, changeAt } from "./refresh.ts";
import { connected, inboxShelf, revisionOf, update } from "./shown-accounts.ts";

const mailApp = ({ app }: PageAccount) => { if (isMailApp(app)) return app; throw new PageError(404, "This account has no mail."); };

/** The lists follow at once. The next look at the account confirms it. */
function follow(userId: string, change: MailChange) {
  if (changesInbox(change)) update(inboxShelf, userId, change.account, source => ({ ...source, messages: afterChange(source.messages, change) }));
  followInLists(user(userId), change);
}

/** Carries out a change and says how to take it back, where the account told where the messages went. */
async function carryOut(userId: string, change: MailChange, { signal, look, send }: Change): Promise<MailChange[]> {
  const { account, refs, from = "INBOX", to } = change, app = mailApp(account);
  const leaves = change.do !== "read" && change.do !== "unread";
  if (app === "gmail" || app === "outlook") {
    for (const calls of hostedMailCalls(change)) await send(() => hostedChange(userId, account.accountId, calls, signal));
    return leaves ? [{ account, do: "move", refs, to: from, ...(change.do === "trash" ? { from: "TRASH" } : to === undefined ? {} : { from: to }) }] : [];
  }
  const secret = secretOf(app, account);
  let placement: MailPlacement | undefined;
  if (leaves) {
    const { authorize, read } = placementOf(app, secret, change.do, to);
    placement = await look(read, authorize);
  }
  const back: MailChange[] = [];
  for (const plan of mailRequests(change)) {
    const { authorize, read } = plannedMail<{ moved?: MovedMail }>(app, plan, placement);
    const { moved } = await send(read, authorize);
    if (leaves && moved) back.push({ account, do: "move", to: String(plan.args.folder), refs: moved.uids.map(uid => mailRef({ folder: moved.folder, uid, uidValidity: moved.uidValidity })) });
  }
  // Half of it back would look like all of it.
  return back.flatMap(item => item.refs).length === refs.length ? back : [];
}

/** `undo` is what takes this back. It is a change like any other, so it needs a click of its own. `revision`: the first inbox that knows about this. */
export async function changeMail(userId: string, change: MailChange): Promise<{ ok: true; undo?: MailChange[]; revision: number }> {
  const undo = await changeAt(inboxShelf, userId, change.account, steps => carryOut(userId, change, steps));
  follow(userId, change);
  return { ok: true, ...(undo.length ? { undo } : {}), revision: revisionOf(user(userId), "inbox") };
}

/** Files take a while on a slow line. */
const FILES_TIMEOUT = 10 * 60_000;
const timeFor = ({ files, forwards }: OutgoingMail) => files?.length || forwards ? FILES_TIMEOUT : undefined;

/** The request with what is in its files. The vault counts and hashes that, and compares it with what the person signed. */
function withContents(plan: MailRequest, files: readonly OutgoingFile[], contents: readonly Buffer[]): MailRequest {
  if (!files.length) return plan;
  const attachments = files.map(({ name, type, sha256 }, index) => ({ filename: name, contentType: type, contentBase64: contents[index]?.toString("base64"), sha256 }));
  return { ...plan, args: { ...plan.args, attachments } };
}

/** Sends once, and says why when it did not go out. */
export async function sendMail(userId: string, mail: OutgoingMail): Promise<MailAnswer> {
  const { account, files = [] } = mail, app = mailApp(account);
  const contents = outgoing(files);
  const answer = await changeAt(inboxShelf, userId, account, async ({ signal, send }): Promise<MailAnswer> => {
    if (app === "gmail" || app === "outlook") {
      if (mail.forwards) throw new PageError(400, "Files can't be forwarded from this account here.");
      const call = hostedSendCall(mail), connectedAt = connected(user(userId), account).account?.connectedAt;
      if (!files.length) await send(() => hostedChange(userId, account.accountId, [call], signal));
      else if (!connectedAt) throw new PageError(404, "This connection changed. Refresh it in Connections.");
      else await send(() => hostedFiles(userId, { ...hostedFilePlan(mail), connectedAt }, call.slug, contents, signal));
      return { ok: true };
    }
    const { authorize, read } = plannedMail<Submitted>(app, withContents(sendRequest(mail), files, contents));
    const receipt = await send(read, authorize);
    if ("failure" in receipt) return { ok: false, ...receipt };
    if ("found" in receipt) return { ok: true };
    const { visible, blind } = receipt;
    if (!visible.accepted.length && !blind.accepted) return { ok: false, failure: "unconfirmed" };
    const missed = [...visible.rejected, ...visible.unconfirmed], missedBlind = blind.rejected + blind.unconfirmed;
    return { ok: true, ...(missed.length ? { missed } : {}), ...(missedBlind ? { missedBlind } : {}) };
  }, timeFor(mail));
  // One that did not go out can still be sent again or kept.
  if (answer.ok) forgetOutgoing(files);
  return answer;
}

/** Keeps a message in the account's own folder for drafts, with its files. */
export async function keepDraft(userId: string, mail: OutgoingMail): Promise<{ ok: true }> {
  const { account, files = [] } = mail, app = mailApp(account);
  if (app === "gmail" || app === "outlook") throw new PageError(400, "This account can't take a draft from here.");
  const contents = outgoing(files);
  await changeAt(inboxShelf, userId, account, async ({ look, send }) => {
    const place = placementOf(app, secretOf(app, account), "draft"), placement = await look(place.read, place.authorize);
    const { authorize, read } = plannedMail(app, withContents(sendRequest(mail, "draft"), files, contents), placement);
    await send(read, authorize);
  }, timeFor(mail));
  forgetOutgoing(files);
  return { ok: true };
}

/** What the pictures of one message may take together. Once that is reached, no more are asked for. */
const MAX_PICTURE_DATA = 40_000_000;
/** Pictures a message points to on the web. Each address was named by the person's click, and the vault fetches it. */
export async function mailPictures(urls: readonly string[]): Promise<{ pictures: Record<string, string> }> {
  const pictures: Record<string, string> = {}, waiting = [...urls];
  let total = 0;
  const next = async () => {
    for (let url = waiting.shift(); url !== undefined && total <= MAX_PICTURE_DATA; url = waiting.shift()) {
      const found = await getBrokerClient().call<{ type: string; data: string } | null>("pages.picture", { url }).catch(() => null);
      if (!found || (total += found.data.length) > MAX_PICTURE_DATA) continue;
      pictures[url] = `data:${found.type};base64,${found.data}`;
    }
  };
  // Each picture has a process of its own while it loads, so only a few go at a time.
  await Promise.all(Array.from({ length: 6 }, next));
  return { pictures };
}
