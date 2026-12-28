// Hands one message to the mail server and says what became of it. Only the server's codes are read from an answer: its
// words can hold anything, also the addresses of blind copies.
import { Readable } from "node:stream";
import nodemailer, { type Transporter } from "nodemailer";
import type SMTPTransport from "nodemailer/lib/smtp-transport/index.js";
import { type Mailbox, smtpReceipt } from "../../shared/mail-address.ts";
import type { SendFailure, SendProblem } from "../../shared/mail-send.ts";
import { isRecord } from "../../shared/record.ts";
import { isSignInRefused } from "../connectors/direct/mail-rules.ts";
import { authorizeProviderSend } from "./provider-authority.ts";

export interface OutboundMailAttachment { filename: string; content: Buffer; contentType: string }
export interface OutboundMail {
  from: string; to: Mailbox[]; cc: Mailbox[]; bcc: Mailbox[]; subject: string; text: string; html?: string;
  inReplyTo?: string; references?: string; messageId?: string; attachments?: OutboundMailAttachment[];
}
/** `found`: the server never answered, but the message is in the account's Sent Mail. */
export type Submitted = ReturnType<typeof smtpReceipt> | SendFailure | { found: string };

/** How far a message got. `handedOver`: its end may have reached the server. `stopped`: this app ended the connection itself. */
export interface SendProgress { handedOver?: true; stopped?: true }

const PIECE = 16 * 1024;
/** A message counts once the server has its end. nodemailer reads from here only after the server asked for the message. */
export function watchHandover(transport: Transporter<SMTPTransport.SentMessageInfo>, progress: SendProgress) {
  async function* passOn(message: Readable) {
    // A whole file can come as one piece. In small ones, the end is not reached while most of it still waits here.
    for await (const chunk of message) for (let at = 0; at < chunk.length; at += PIECE) yield chunk.subarray(at, at + PIECE);
    progress.handedOver = true;
  }
  transport.use("stream", (mail, done) => {
    mail.message.processFunc(message => Readable.from(passOn(message), { objectMode: false, highWaterMark: 1 }));
    done();
  });
}

const REPLY = /^([45]\d\d)(?:[ -]([45]\.\d{1,3}\.\d{1,3})(?!\S))?/;
const LIMITS = new Set(["5.4.5", "5.1.90", "4.7.28", "4.5.3", "5.5.3"]);
const TOO_LARGE = new Set(["5.3.4", "5.2.3"]);
const NOT_THIS_SENDER = new Set(["5.7.60", "5.2.252"]);

/** What a refusal means. Services agree on few of these codes, so the rest only counts as refused. */
function refusal(status: string, detail: string, command: unknown): SendProblem {
  if (LIMITS.has(detail)) return "limit";
  if (TOO_LARGE.has(detail) || status === "552" && !detail) return "size";
  if (status.startsWith("4")) return "later";
  if (command === "RCPT TO") return "recipients";
  if (NOT_THIS_SENDER.has(detail) || command === "MAIL FROM") return "sender";
  return /^5\.[67]\./.test(detail) || status === "554" ? "blocked" : "refused";
}

/** Why a message did not go out. Without an answer from the server, that depends on how far it got. */
export function sendFailure(error: unknown, progress: SendProgress): SendFailure {
  if (isSignInRefused(error)) return { failure: "signIn" };
  const { command, code, response } = isRecord(error) ? error : {};
  const [, status, detail = ""] = typeof response === "string" && REPLY.exec(response) || [];
  if (status) return { failure: refusal(status, detail, command), code: detail ? `${status} ${detail}` : status };
  if (code === "EMESSAGE" && command === "MAIL FROM") return { failure: "size" };
  // Whatever was still waiting here when this app ended the connection never left, and the end of a message comes last.
  if (progress.stopped) return { failure: "stopped" };
  return { failure: progress.handedOver ? "unconfirmed" : "interrupted" };
}

/** Sends once. Of the recipients, only the outcome comes back. */
export async function submitMail(transport: Pick<Transporter<SMTPTransport.SentMessageInfo>, "sendMail">, message: OutboundMail, progress: SendProgress = { handedOver: true }): Promise<Exclude<Submitted, { found: string }>> {
  await authorizeProviderSend();
  try {
    return smtpReceipt(await transport.sendMail(message), [...message.to, ...message.cc], message.bcc);
  } catch (error) { return sendFailure(error, progress); }
}

/** The message as a file, for the folder with drafts. Unlike a sent one, a draft still names its blind copies. */
export async function rawMail(message: OutboundMail): Promise<Buffer> {
  const { message: raw } = await nodemailer.createTransport({ streamTransport: true, buffer: true, newline: "windows" }).sendMail(message);
  return Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), "utf8");
}
