// What the person does with mail on the Inbox page: mark, archive, delete, move and send. The vault lets each of these
// through once, because the person's click named it. See server/broker/page-changes.ts.
import type { MailChange, OutgoingMail } from "../../shared/page-changes.ts";
import { isMailApp, type PageAccount } from "../../shared/pages.ts";
import type { MailPlacement } from "../connectors/direct/imap-operations.ts";
import { placementOf, plannedMail } from "../connectors/direct/mail-page.ts";
import { hostedMailCalls, hostedSendCall, mailRequests, sendRequest } from "../broker/page-changes.ts";
import { getBrokerClient } from "../broker/client.ts";
import { hostedChange } from "./hosted.ts";
import { secretOf } from "./inbox.ts";
import { PageError } from "./page-error.ts";
import { type Change, changeAt } from "./refresh.ts";
import { inboxShelf, update } from "./shown-accounts.ts";

const mailApp = ({ app }: PageAccount) => { if (isMailApp(app)) return app; throw new PageError(404, "This account has no mail."); };

/** The list follows at once. The next look at the account confirms it. */
function follow(userId: string, { account, do: action, refs }: MailChange) {
  const named = new Set(refs);
  update(inboxShelf, userId, account, source => ({ ...source, messages: action === "read" || action === "unread"
    ? source.messages.map(({ unread, ...message }) => (named.has(message.ref) ? action === "unread" : unread) ? { ...message, unread: true } : message)
    : source.messages.filter(message => !named.has(message.ref)) }));
}

async function carryOut(userId: string, change: MailChange, { signal, look, send }: Change) {
  const { account } = change, app = mailApp(account);
  if (app === "gmail" || app === "outlook") {
    for (const calls of hostedMailCalls(change)) await send(() => hostedChange(userId, account.accountId, calls, signal));
    return;
  }
  const secret = secretOf(app, account);
  let placement: MailPlacement | undefined;
  if (change.do === "archive" || change.do === "trash" || change.do === "move") {
    const { authorize, read } = placementOf(app, secret, change.do, change.to);
    placement = await look(read, authorize);
  }
  for (const plan of mailRequests(change)) {
    const { authorize, read } = plannedMail(app, plan, placement);
    await send(read, authorize);
  }
}

export async function changeMail(userId: string, change: MailChange): Promise<{ ok: true }> {
  await changeAt(inboxShelf, userId, change.account, steps => carryOut(userId, change, steps));
  follow(userId, change);
  return { ok: true };
}

type Receipt = { failure: "recipients" | "unconfirmed" } | { visible: Record<"accepted" | "rejected" | "unconfirmed", string[]>; blind: Record<"accepted" | "rejected" | "unconfirmed", number> };

/** Sends once. `missed` names the addresses that did not take it, when others did. */
export async function sendMail(userId: string, mail: OutgoingMail): Promise<{ ok: true; missed?: string[] }> {
  const { account } = mail, app = mailApp(account);
  return changeAt(inboxShelf, userId, account, async ({ signal, send }) => {
    if (app === "gmail" || app === "outlook") {
      if (mail.forwards) throw new PageError(400, "Files can't be forwarded from this account here.");
      await send(() => hostedChange(userId, account.accountId, [hostedSendCall(mail)], signal));
      return { ok: true };
    }
    const { authorize, read } = plannedMail<Receipt>(app, sendRequest(mail));
    const receipt = await send(read, authorize);
    if ("failure" in receipt) throw receipt.failure === "recipients" ? new PageError(400, "The mail server did not accept these addresses.") : new Error("Delivery was not confirmed.");
    const missed = [...receipt.visible.rejected, ...receipt.visible.unconfirmed];
    if (!receipt.visible.accepted.length && !receipt.blind.accepted) throw new Error("Delivery was not confirmed.");
    return { ok: true, ...(missed.length ? { missed } : {}) };
  });
}

/** Pictures a message points to on the web. Each address was named by the person's click, and the vault fetches it. */
export async function mailPictures(urls: readonly string[]): Promise<{ pictures: Record<string, string> }> {
  const pictures: Record<string, string> = {}, waiting = [...urls];
  let total = 0;
  const next = async () => {
    for (let url = waiting.shift(); url !== undefined; url = waiting.shift()) {
      const found = await getBrokerClient().call<{ type: string; data: string } | null>("pages.picture", { url }).catch(() => null);
      if (!found || (total += found.data.length) > 40_000_000) continue;
      pictures[url] = `data:${found.type};base64,${found.data}`;
    }
  };
  // Each picture has a process of its own while it loads, so only a few go at a time.
  await Promise.all(Array.from({ length: 6 }, next));
  return { pictures };
}
