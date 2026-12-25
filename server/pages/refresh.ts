// Reads the accounts shown on a page. The app does it itself: no model sees anything, and the vault allows only what the
// person confirmed for that page. What it finds is kept by shown-accounts.ts.
import { createHash } from "node:crypto";
import { accountOnly, type AccountPage, FRESH_MS, isFreeToRead, type PageAccount, type PageProblem, type PageSource, samePageAccount } from "../../shared/pages.ts";
import type { DirectAuthorization } from "../broker/direct-effect.ts";
import { trackTaskRefusal, withProviderDispatch, withScheduledDispatch } from "../broker/client.ts";
import { connectionIsOff } from "../connectors/connection-permissions.ts";
import { classifyFailure } from "../models/failure-classification.ts";
import { user } from "../store/db.ts";
import { PageError } from "./page-error.ts";
import { connected, forgetDisconnected, type Shelf, update } from "./shown-accounts.ts";

const TIMEOUT = 60_000;
/** Read by the vault, which knows what each page may read. See server/broker/page-reads.ts. */
const taskOf = (page: AccountPage) => `page-${page}.` + createHash("sha256").update(page).digest("hex");

/** One look at one account. `run` is the only way out, and it checks the choice to show the account again before every request. */
export interface Look {
  account: PageAccount;
  signal: AbortSignal;
  run: <T>(work: () => Promise<T>, authorize?: DirectAuthorization) => Promise<T>;
}

function problemOf(error: unknown): PageProblem {
  const words = error instanceof Error ? error.message : String(error);
  return classifyFailure(words) === "refused" || /access denied|rejected|reconnect/i.test(words) ? "account" : "unreachable";
}

function checkShown<S extends PageSource>(shelf: Shelf<S>, userId: string, account: PageAccount) {
  const state = user(userId);
  const { conn, account: live } = connected(state, account);
  if (!conn || !live || connectionIsOff(conn) || !shelf.read(state).some(source => samePageAccount(source, account))) throw new Error("This account is no longer shown here.");
}

/**
 * Runs one look. What went wrong is written beside the account, where the page shows it, unless nobody asked for this look.
 * A withdrawn permission also takes along what was read with it.
 */
export async function lookAt<S extends PageSource, T>(shelf: Shelf<S>, userId: string, account: PageAccount, work: (look: Look) => Promise<T>, { quiet = false } = {}): Promise<{ found: T } | undefined> {
  const signal = AbortSignal.timeout(TIMEOUT);
  const check = () => checkShown(shelf, userId, account);
  const look: Look = {
    account, signal,
    run: (step, authorize) => withScheduledDispatch(taskOf(shelf.page), true, () => withProviderDispatch(check, signal, step, authorize, true)),
  };
  const { result, refused } = await trackTaskRefusal(() => work(look));
  if (refused) update(shelf, userId, account, () => ({ ...shelf.blank(account), problem: "permission" as const }));
  else if (result.status === "fulfilled") return { found: result.value };
  else if (!quiet) update(shelf, userId, account, source => ({ ...source, problem: problemOf(result.reason) }));
}

/** What went wrong with a change, as the page can explain it: it can't be done, the item moved on, or nobody can tell. */
function changeProblem(error: unknown): PageError {
  if (error instanceof PageError) return error;
  const words = error instanceof Error ? error.message : String(error);
  if (/not confirm|unconfirmed|timed out|aborted|did not (?:answer|complete)/i.test(words)) return new PageError(409, "The account did not confirm this. Check there before you try again.");
  if (/remove the credential/i.test(words)) return new PageError(422, "This holds a password or key. Take it out before you send it.");
  if (/larger than|exceeds? .*(?:MB|MiB)|too large|\b552\b/i.test(words)) return new PageError(413, "This is too large to send.");
  if (/changed|no longer|unavailable|\b(?:404|409|412)\b|stale/i.test(words)) return new PageError(404, "This changed in the meantime. Look at it again.");
  return new PageError(400, words);
}

export interface Change { signal: AbortSignal; look: Look["run"]; send: Look["run"] }
/**
 * Carries out something the person just did on the page. The vault knows it from their click and lets it through once, so
 * `send` runs without the page's own permission, which never covers a change. `look` is for finding out what to send.
 */
export async function changeAt<S extends PageSource, T>(shelf: Shelf<S>, userId: string, account: PageAccount, work: (change: Change) => Promise<T>, timeout = TIMEOUT): Promise<T> {
  const signal = AbortSignal.timeout(timeout);
  const check = () => {
    checkShown(shelf, userId, account);
    if (connected(user(userId), account).conn?.access === "read") throw new PageError(403, "This account is set to reading only in Connections.");
  };
  try {
    check();
    return await work({
      signal, look: (step, authorize) => withScheduledDispatch(taskOf(shelf.page), true, () => withProviderDispatch(check, signal, step, authorize, true)),
      send: (step, authorize) => withProviderDispatch(check, signal, step, authorize),
    });
  } catch (error) { throw changeProblem(error); }
}

/** An account that failed is asked again sooner, but not each time the person comes back to the window. */
const RETRY_MS = 60_000;

/** Looks again at the accounts on a page. Opening it skips what was read a moment ago, and Start only looks where that is free. */
export function pageRefresher<S extends PageSource>(shelf: Shelf<S>, read: (userId: string, look: Look, now: number) => Promise<S>) {
  const running = new Map<string, Promise<void>>();
  const tried = new Map<string, number>();
  const keyOf = (userId: string, account: PageAccount) => JSON.stringify([userId, accountOnly(account)]);

  async function refresh(userId: string, account: PageAccount, now: number) {
    const { conn, account: live } = connected(user(userId), account);
    const stopped: PageProblem | undefined = !conn || !live ? "account" : connectionIsOff(conn) ? "off" : live.status !== "active" ? "account" : undefined;
    if (stopped) {
      // Nothing was asked, so there is nothing to wait for once the connection works again.
      tried.delete(keyOf(userId, account));
      return update(shelf, userId, account, source => ({ ...source, problem: stopped }));
    }
    tried.set(keyOf(userId, account), now);
    const answer = await lookAt(shelf, userId, account, look => read(userId, look, now));
    if (answer) update(shelf, userId, account, () => ({ ...answer.found, checkedAt: Date.now() }));
  }

  /** `only`: one account, after the person changed something in it. */
  return async (userId: string, { force = false, free = false, only }: { force?: boolean; free?: boolean; only?: PageAccount } = {}, now = Date.now()): Promise<{ sources: S[] }> => {
    forgetDisconnected(userId);
    // Start asks an account that counts against a limit once, when there is nothing of it to show yet.
    const costs = (source: S) => free && !isFreeToRead(source.app) && (!!source.checkedAt || !!source.problem);
    const due = shelf.read(user(userId)).filter(source => (!only || samePageAccount(source, only)) && !costs(source) &&
      (force || (source.problem ? now - (tried.get(keyOf(userId, source)) ?? 0) >= RETRY_MS : !source.checkedAt || now - source.checkedAt >= FRESH_MS)));
    await Promise.all(due.map(source => {
      const account = accountOnly(source), key = keyOf(userId, account);
      const work = running.get(key) ?? refresh(userId, account, now).finally(() => running.delete(key));
      running.set(key, work);
      return work;
    }));
    return { sources: shelf.read(user(userId)) };
  };
}
