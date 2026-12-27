import { classifyFailure, type FailureKind } from "../models/failure-classification.ts";

export { classifyFailure };
//
// Several things here run on a sign-in rather than a key: ChatGPT and OpenRouter (through Pi), a
// Claude plan (through the Claude Code app) and Composio (app connections). Each renews in its own
// way, so each registers how. Everything around the renewing is the same for all of them and is
// decided here, once:
//
// - Before a sign-in is used it is checked, and renewed if it has run out (ensureSignedIn).
// - A renewal that could not get through is tried once more. That is common for the first request
//   after the computer wakes up, when the connection is not quite back yet.
// - Not getting through is a connection problem and the sign-in is still good. Only a provider
//   that answers "sign in again" makes a sign-in expired. The person is told which it was.
// - An expired sign-in is remembered until the person signs in again, so every screen that shows
//   the provider can say so (signInAttention).
// - When the app is opened, sign-ins that have run out are renewed in the background, so the
//   first message does not have to wait for it (warmSignIns).
// - The provider's own words go to the runtime log. The person gets a plain explanation.
//
// This file knows nothing about any particular provider and imports none of them.

import { scrubLogMessage } from "../store/private.ts";

export type SignInProblem = "unreachable" | "expired";

/** A sign-in could not be made usable. `raw` is the provider's own wording, for the log. */
export class SignInError extends Error {
  constructor(
    readonly signInId: string,
    readonly signInName: string,
    readonly problem: SignInProblem,
    readonly raw: string,
  ) {
    super(problem === "expired" ? `${signInName} is asking for a new sign-in. ${raw}` : `${signInName} could not be reached to renew the sign-in. ${raw}`);
    this.name = "SignInError";
  }
}

/** Thrown by a sign-in's own `renew` when it knows the provider wants a new sign-in. */
export class SignInExpired extends Error {
  constructor(message = "The provider asked for a new sign-in.") {
    super(message);
    this.name = "SignInExpired";
  }
}

export interface SignIn {
  id: string;
  /** The provider's name, as the person knows it. */
  name: string;
  /**
   * When the saved sign-in runs out, in milliseconds. `null` means signed in with nothing to
   * watch from here (the Claude Code app renews its own). `undefined` means there is no sign-in
   * to keep: signed out, or connected with a key.
   */
  expiresAt(): Promise<number | null | undefined> | number | null | undefined;
  /** Makes the sign-in usable now, renewing it if it has run out. Throws in the provider's own words. */
  renew(): Promise<void>;
}

const signIns = new Map<string, SignIn>();
const attention = new Map<string, string>();
const listeners: ((id: string) => void)[] = [];
const inFlight = new Map<string, Promise<void>>();
/** Counts how often each sign-in was replaced, so a renewal of an earlier one cannot speak for it. */
const replaced = new Map<string, number>();

/** How long to wait before the one retry of a renewal, or of a request that never got through. */
export const RETRY_AFTER_MS = 2_000;
/** Sign-ins with less than this left are renewed when the app is opened. */
const WARM_WINDOW_MS = 5 * 60_000;

export function registerSignIn(signIn: SignIn): void {
  signIns.set(signIn.id, signIn);
}

/** Called when a sign-in starts or stops needing the person, so screens can be updated. */
export function onSignInAttention(listener: (id: string) => void): void {
  listeners.push(listener);
}

function setAttention(id: string, message: string | undefined): void {
  if (attention.get(id) === message) return;
  if (message === undefined) attention.delete(id);
  else attention.set(id, message);
  for (const listener of listeners) listener(id);
}

/** A plain sentence when this sign-in needs the person (the provider asked for a new sign-in). */
export function signInAttention(id: string): string | undefined {
  return attention.get(id);
}

/** The person signed in again, or signed out: whatever was wrong no longer applies. */
export function signInSettled(id: string): void {
  replaced.set(id, (replaced.get(id) ?? 0) + 1);
  inFlight.delete(id);
  setAttention(id, undefined);
}

// ---------- Telling failures apart ----------

// Already re-exported from ../models/failure-classification.ts

const words = (err: unknown): string => (err instanceof Error ? err.message : String(err)).replace(/\s+/g, " ").trim();
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// ---------- Before use ----------

async function renewWithRetry(signIn: SignIn): Promise<void> {
  const before = replaced.get(signIn.id);
  if ((await signIn.expiresAt()) === undefined) return;
  for (let attempt = 1; ; attempt++) {
    try {
      await signIn.renew();
      if (replaced.get(signIn.id) === before) setAttention(signIn.id, undefined);
      return;
    } catch (err) {
      const raw = words(err);
      const kind: FailureKind = err instanceof SignInExpired ? "refused" : classifyFailure(raw);
      if (kind === "unreachable" && attempt === 1) {
        await pause(RETRY_AFTER_MS);
        continue;
      }
      console.warn(`[sign-in] ${signIn.name} could not be renewed:`, scrubLogMessage(raw));
      if (kind === "unreachable") throw new SignInError(signIn.id, signIn.name, "unreachable", raw);
      if (kind === "refused") {
        if (replaced.get(signIn.id) !== before) throw new SignInError(signIn.id, signIn.name, "expired", raw);
        throw signInRefused(signIn.id, raw) ?? err;
      }
      throw err;
    }
  }
}

/**
 * The one step everything takes before using a saved sign-in. Does nothing for a provider that is
 * connected with a key or not connected at all. Requests that arrive together share one renewal.
 */
export function ensureSignedIn(id: string): Promise<void> {
  const signIn = signIns.get(id);
  if (!signIn) return Promise.resolve();
  let work = inFlight.get(id);
  if (!work) {
    const renewal = renewWithRetry(signIn).finally(() => {
      if (inFlight.get(id) === renewal) inFlight.delete(id);
    });
    work = renewal;
    inFlight.set(id, work);
  }
  return work;
}

// ---------- After use ----------

/**
 * A request made with this sign-in came back refused. Remembers that the sign-in needs the person
 * and returns the error to show. Returns nothing when the provider is not connected by sign-in.
 */
export function signInRefused(id: string, raw: string): SignInError | undefined {
  const signIn = signIns.get(id);
  if (!signIn) return undefined;
  setAttention(id, `${signIn.name} is asking you to sign in again.`);
  return new SignInError(id, signIn.name, "expired", raw);
}

/** Whether a failed request is worth the one retry: it never got through, so nothing was done. */
export function worthRetrying(raw: string): boolean {
  return classifyFailure(raw) === "unreachable";
}

// ---------- When the app is opened ----------

let warmedAt = 0;

/**
 * Renews, in the background, the sign-ins that have run out or are about to. Called when the app
 * is opened or comes back after a break. Quiet on purpose: if it fails, the next request tries
 * again and that is where the person is told.
 */
export function warmSignIns(): void {
  if (Date.now() - warmedAt < 30_000) return;
  warmedAt = Date.now();
  for (const signIn of signIns.values()) {
    void (async () => {
      try {
        const expires = await signIn.expiresAt();
        if (typeof expires === "number" && expires - Date.now() < WARM_WINDOW_MS) await ensureSignedIn(signIn.id);
      } catch {
        // Already logged by the renewal.
      }
    })();
  }
}

// ---------- Telling the person ----------

export interface PlainProblem {
  title: string;
  detail: string;
  action: "model-settings" | "retry";
}

/** The same words for the same problem, whichever sign-in it was. */
export function explainSignInError(err: SignInError): PlainProblem {
  if (err.problem === "unreachable") {
    return {
      title: `Could not reach ${err.signInName}`,
      detail: "Your sign-in could not be renewed just now. Check your internet connection and try again.",
      action: "retry",
    };
  }
  return {
    title: "Your sign-in has expired",
    detail: `${err.signInName} is asking you to sign in again. Reconnect it, then try again.`,
    action: "model-settings",
  };
}
