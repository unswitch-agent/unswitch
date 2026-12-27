// Reads the accounts shown on a page. The app does it itself: no model sees anything, and the vault allows only what the
// person confirmed for that page. What it finds is kept by shown-accounts.ts.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { accountOnly, type AccountPage, isFreeToRead, type PageAccount, type PageProblem, type PageSource, samePageAccount, type SeenOn } from "../../shared/pages.ts";
import type { DirectAuthorization } from "../broker/direct-effect.ts";
import { trackTaskRefusal, withProviderDispatch, withScheduledDispatch } from "../broker/client.ts";
import { connectionIsOff } from "../connectors/connection-permissions.ts";
import { classifyFailure } from "../models/failure-classification.ts";
import { user } from "../store/db.ts";
import { APART_MS, lookEvery, Pace, SETTLE_MS } from "./pace.ts";
import { PageError } from "./page-error.ts";
import { connected, forgetDisconnected, revisionOf, type Shelf, update } from "./shown-accounts.ts";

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
 * `part`: it is about one message, folder or search. Whoever asked is told when that fails, and only a sign-in that no
 * longer works says something about the account. A withdrawn permission also takes along what was read with it.
 */
export async function lookAt<S extends PageSource, T>(shelf: Shelf<S>, userId: string, account: PageAccount, work: (look: Look) => Promise<T>, { quiet = false, part = false } = {}): Promise<{ found: T } | undefined> {
  const signal = AbortSignal.timeout(TIMEOUT);
  const check = () => checkShown(shelf, userId, account);
  const look: Look = {
    account, signal,
    run: (step, authorize) => withScheduledDispatch(taskOf(shelf.page), true, () => withProviderDispatch(check, signal, step, authorize, true)),
  };
  const { result, refused } = await trackTaskRefusal(() => work(look));
  if (refused) update(shelf, userId, account, () => ({ ...shelf.blank(account), problem: "permission" as const }));
  else if (result.status === "fulfilled") return { found: result.value };
  else if (!quiet) {
    const problem = problemOf(result.reason);
    if (!part || problem === "account") update(shelf, userId, account, source => ({ ...source, problem }));
  }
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

/** Timers keep the context they were set in. A look after a change is the page's own, never part of the chat or task that made it. */
const onItsOwn = AsyncLocalStorage.snapshot();

/** `seen`: where the person is, which decides what is due. `only`: one account. `force` looks whether or not it is due. */
interface Asked { force?: boolean; seen?: SeenOn; only?: PageAccount }

/**
 * Looks again at the accounts on a page, one look at a time for each: when it is due, when the person asks, and shortly
 * after something in the account was changed through this app.
 */
export function pageRefresher<S extends PageSource>(shelf: Shelf<S>, read: (userId: string, look: Look, now: number) => Promise<S>) {
  const running = new Map<string, { before: number; work: Promise<void> }>();
  const changes = new Map<string, number>(), soon = new Map<string, NodeJS.Timeout>(), followed = new Map<string, number>();
  const pace = new Pace();
  const keyOf = (userId: string, account: PageAccount) => JSON.stringify([userId, accountOnly(account)]);
  const changesOf = (key: string) => changes.get(key) ?? 0;

  function stopped(userId: string, account: PageAccount): PageProblem | undefined {
    const { conn, account: live } = connected(user(userId), account);
    return !conn || !live ? "account" : connectionIsOff(conn) ? "off" : live.status !== "active" ? "account" : undefined;
  }

  async function lookOnce(userId: string, account: PageAccount, key: string, now: number) {
    const problem = stopped(userId, account);
    if (problem) {
      // Nothing was asked, so there is nothing to wait for once the connection works again.
      pace.forget(key);
      return update(shelf, userId, account, source => ({ ...source, problem }));
    }
    const before = changesOf(key);
    clearTimeout(soon.get(key));
    soon.delete(key);
    pace.began(key, now);
    const answer = await lookAt(shelf, userId, account, look => read(userId, look, now));
    pace.ended(key, !!answer);
    // A change overtook this look, so it may still have what was just deleted or moved. The look after that change knows.
    if (answer && changesOf(key) === before) update(shelf, userId, account, () => ({ ...answer.found, checkedAt: Date.now() }));
  }

  /** `rounds`: how often to look again when a change overtook the look, for whoever waits for the answer. */
  async function look(userId: string, account: PageAccount, now: number, rounds: number): Promise<void> {
    const key = keyOf(userId, account);
    let one = running.get(key);
    if (!one) {
      one = { before: changesOf(key), work: lookOnce(userId, account, key, now).finally(() => running.delete(key)) };
      running.set(key, one);
    }
    await one.work;
    if (rounds > 1 && changesOf(key) !== one.before) await look(userId, account, now, rounds - 1);
  }

  function isDue(userId: string, source: S, seen: SeenOn, now: number) {
    const key = keyOf(userId, source), every = lookEvery(seen, isFreeToRead(source.app));
    // An account that has just been shown has nothing yet, whatever happened to it before.
    if (stopped(userId, source) || !source.checkedAt && !source.problem && every !== Infinity) return true;
    return !soon.has(key) && pace.due(key, every, now, source.problem ? undefined : source.checkedAt);
  }

  async function refresh(userId: string, { force = false, seen = "page", only }: Asked = {}, now = Date.now()): Promise<{ sources: S[]; revision: number }> {
    forgetDisconnected(userId);
    const due = shelf.read(user(userId)).filter(source => (!only || samePageAccount(source, only)) && (force || isDue(userId, source, seen, now)));
    await Promise.all(due.map(source => look(userId, accountOnly(source), now, force ? 3 : 1)));
    const state = user(userId);
    return { sources: shelf.read(state), revision: revisionOf(state, shelf.page) };
  }

  return Object.assign(refresh, {
    /** How many changes an account has had. A look that began before the last of them may not know about it. */
    changes: (userId: string, account: PageAccount) => changesOf(keyOf(userId, account)),
    /** Something in this account was changed. Whoever did it, the page looks at it again in a moment. */
    changed(userId: string, account: PageAccount) {
      const key = keyOf(userId, account), costs = !isFreeToRead(account.app);
      changes.set(key, changesOf(key) + 1);
      clearTimeout(soon.get(key));
      const wait = Math.max(SETTLE_MS, costs ? (followed.get(key) ?? 0) + APART_MS - Date.now() : 0);
      soon.set(key, onItsOwn(() => setTimeout(() => {
        soon.delete(key);
        followed.set(key, Date.now());
        // What an account answers is shown on the page. Anything else waits for the next look.
        void refresh(userId, { force: true, only: account }).catch(() => console.warn("A page could not look again after a change."));
      }, wait).unref()));
    },
  });
}
