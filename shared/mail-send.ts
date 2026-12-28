// What became of an email that the mail server did not clearly take. The vault works it out from the server's codes. The
// server's own words never leave the vault: it can write anything there, also the addresses of blind copies.

/** `unconfirmed`: nobody can tell. `missing`: the same, but it isn't in Sent Mail either, where this service puts all that is sent. */
const UNSURE = ["unconfirmed", "missing"] as const;
/** The same message would be turned away again. */
const FINAL = ["signIn", "recipients", "sender", "blocked", "size"] as const;
/** `stopped`: this app ended it, because it could no longer check that it may send. */
const PASSING = ["limit", "later", "refused", "connection", "interrupted", "stopped"] as const;
export const SEND_PROBLEMS = [...FINAL, ...PASSING, ...UNSURE] as const;
export type SendProblem = typeof SEND_PROBLEMS[number];

/** `code`: the numbers the server answered with, such as "552 5.7.0". They can be looked up. */
export interface SendFailure { failure: SendProblem; code?: string }

const within = (list: readonly SendProblem[], problem: SendProblem) => list.includes(problem);
export const isSendProblem = (value: unknown): value is SendProblem => SEND_PROBLEMS.some(problem => problem === value);
export const isServerCode = (value: unknown): value is string => typeof value === "string" && /^[45]\d\d(?: [45]\.\d{1,3}\.\d{1,3})?$/.test(value);
/** False when the message may have gone out all the same. */
export const surelyUnsent = (problem: SendProblem) => !within(UNSURE, problem);
/** Whether sending exactly the same message once more can help. */
export const canRetry = (problem: SendProblem) => !within(FINAL, problem);
/** A draft goes through the same sign-in, so it can't be kept either while that is refused. */
export const canKeepDraft = (problem: SendProblem) => problem !== "signIn";

/** The heading: what is known. */
export const sendStatusKey = (problem: SendProblem) => surelyUnsent(problem) ? "mail.send.notSent" : problem === "missing" ? "mail.send.probablyNot" : "mail.send.notConfirmed";
/** The sentence below it: why. Proton Mail goes through an app on this computer, so there it isn't about the internet. */
export const sendReasonKey = (app: string, problem: SendProblem) => app === "proton-mail" && problem === "connection" ? "mail.send.bridge" : `mail.send.${problem}` as const;
