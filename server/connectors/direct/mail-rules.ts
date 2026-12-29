// Pure direct-mail profile metadata and header/endpoint validators shared between runtime and broker (`F273`).

import { isPermissionRefusal } from "../../broker/protocol.ts";
import { isRenewalProblem } from "../../broker/token-renewal.ts";
import { brandCopy, ownPorts } from "../../../shared/brand.ts";
import { resolveDirectServers } from "../../../shared/direct-servers.ts";
import { isLoopbackHost } from "../../../shared/http-target.ts";
import { MAIL_HEADER_CONTROLS } from "../../../shared/mail-address.ts";

export type DirectMailAppId = "icloud-mail" | "proton-mail" | "yahoo-mail" | "imap-mail";

export function isDirectMailApp(app: string): app is DirectMailAppId {
  return typeof app === "string" && Object.hasOwn(MAIL_PROFILES, app);
}

export interface MailServerProfile {
  app: DirectMailAppId;
  prefix: string;
  name: string;
  imapHost: string;
  imapPort: number;
  imapSecure: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  loopbackOnly: boolean;
}

// Generic IMAP/SMTP hosts belong to individual accounts. There is no fallback server.
export const MAIL_PROFILES: Record<Exclude<DirectMailAppId, "imap-mail">, MailServerProfile> &
  { "imap-mail": Pick<MailServerProfile, "app" | "prefix" | "name"> } = {
  "imap-mail": { app: "imap-mail", prefix: "imap_mail", name: "IMAP/SMTP mail" },
  "icloud-mail": {
    app: "icloud-mail",
    prefix: "icloud_mail",
    name: "iCloud Mail",
    imapHost: "imap.mail.me.com",
    imapPort: 993,
    imapSecure: true,
    smtpHost: "smtp.mail.me.com",
    smtpPort: 587,
    smtpSecure: false,
    loopbackOnly: false,
  },
  "proton-mail": {
    app: "proton-mail",
    prefix: "proton_mail",
    name: "Proton Mail",
    imapHost: "127.0.0.1",
    imapPort: 1143,
    imapSecure: false,
    smtpHost: "127.0.0.1",
    smtpPort: 1025,
    smtpSecure: false,
    loopbackOnly: true,
  },
  "yahoo-mail": {
    app: "yahoo-mail",
    prefix: "yahoo_mail",
    name: "Yahoo Mail",
    imapHost: "imap.mail.yahoo.com",
    imapPort: 993,
    imapSecure: true,
    smtpHost: "smtp.mail.yahoo.com",
    smtpPort: 465,
    smtpSecure: true,
    loopbackOnly: false,
  },
};

export function validateLoopbackHost(host: string | undefined, fallback = "127.0.0.1"): string {
  const cleaned = (host ?? fallback).trim().toLowerCase().replace(/\.+$/, "");
  if (!isLoopbackHost(cleaned) || cleaned.startsWith("[")) {
    throw new Error("Proton Mail Bridge must connect to a local loopback address (127.0.0.1, localhost, or ::1).");
  }
  return cleaned;
}

export function validatePort(port: number | undefined, fallback: number, label: string): number {
  if (port === undefined) return fallback;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${label} must be a port number between 1 and 65535.`);
  }
  return port;
}

export type MailEndpointInputs = Parameters<typeof resolveDirectServers>[0];

export function resolveMailEndpoints(app: DirectMailAppId, secret: MailEndpointInputs) {
  if (!isDirectMailApp(app)) throw new Error("Unsupported mail app.");
  if (app === "imap-mail") {
    const servers = resolveDirectServers(secret);
    return { ...servers, imapSecure: true, smtpSecure: servers.smtpPort === 465, allowSelfSignedLoopback: false };
  }
  const profile = MAIL_PROFILES[app];
  if (!profile.loopbackOnly) {
    return {
      imapHost: profile.imapHost,
      imapPort: profile.imapPort,
      imapSecure: profile.imapSecure,
      smtpHost: profile.smtpHost,
      smtpPort: profile.smtpPort,
      smtpSecure: profile.smtpSecure,
      allowSelfSignedLoopback: false,
    };
  }
  const imapHost = validateLoopbackHost(secret.imapHost, profile.imapHost);
  const smtpHost = validateLoopbackHost(secret.smtpHost, profile.smtpHost);
  const imapPort = validatePort(secret.imapPort, profile.imapPort, "IMAP port");
  const smtpPort = validatePort(secret.smtpPort, profile.smtpPort, "SMTP port");
  const reserved = ownPorts();
  if (reserved.includes(imapPort) || reserved.includes(smtpPort)) throw new Error(`Choose Bridge ports different from ${brandCopy().name}'s own ports.`);
  return {
    imapHost,
    imapPort,
    imapSecure: imapPort === 993,
    smtpHost,
    smtpPort,
    smtpSecure: smtpPort === 465,
    // Proton Mail Bridge uses a local self-signed TLS certificate on 127.0.0.1.
    allowSelfSignedLoopback: true,
  };
}

const MESSAGE_ID_RE = /^<[^<>\s@\r\n\0]+@[^<>\s@\r\n\0]+>$/;

export function validateMailHeaderValue(value: string, fieldName: string): string {
  if (MAIL_HEADER_CONTROLS.test(value)) {
    throw new Error(`Invalid ${fieldName}: line breaks and control characters are not allowed in email headers.`);
  }
  return value.trim();
}

export function validateMessageId(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const value = validateMailHeaderValue(String(raw), "in_reply_to");
  if (!value) return undefined;
  if (!MESSAGE_ID_RE.test(value)) {
    throw new Error("Invalid in_reply_to: expected an RFC 5322 Message-ID such as <id@example.com>.");
  }
  return value;
}

export const MAX_MAIL_READ_BATCH = 10;

/** Names one message of a folder. A server that numbers its messages anew changes the first half. */
export const mailMark = ({ uid, uidValidity }: { uid: number; uidValidity: string }) => `${uidValidity}.${uid}`;

/** Parses and deduplicates single (`uid`) or batched (`uids`) positive IMAP message UIDs. */
export function parseReadUids(args: Record<string, unknown>): number[] {
  if (args.uids !== undefined && !Array.isArray(args.uids)) {
    throw new Error("Provide uids as a list of positive message UIDs.");
  }
  const raw = [
    ...(args.uid !== undefined ? [args.uid] : []),
    ...(Array.isArray(args.uids) ? args.uids : []),
  ];
  if (!raw.length) {
    throw new Error("Provide a valid positive message UID or uids list.");
  }
  const seen = new Set<number>();
  for (const item of raw) {
    const uid = typeof item === "number" ? item : Number(item);
    if (!Number.isSafeInteger(uid) || uid < 1 || uid > 0xffffffff) {
      throw new Error("Provide a valid positive message UID.");
    }
    seen.add(uid);
  }
  if (seen.size > MAX_MAIL_READ_BATCH) {
    throw new Error(`Read at most ${MAX_MAIL_READ_BATCH} messages per call.`);
  }
  return [...seen];
}

// A custom server controls the authentication transcript, including its error
// messages. Return only fixed guidance to the caller, never remote text.
const mailRejected = "The mail server rejected sign-in. Check your account and confirm IMAP and SMTP access are enabled.";
const mailUnavailable = "Could not verify both mail servers. Check the IMAP and SMTP hosts, ports and TLS settings.";
export const mailUnconfirmed = "The mail operation could not be confirmed. Check the original mailbox before retrying.";
export const MAIL_TOO_LARGE = "The attached files are larger than 20 MB together.";

/** The mail libraries mark a refused sign-in on the error. Its message only says "Command failed". */
export function isSignInRefused(error: unknown): boolean {
  return typeof error === "object" && error !== null && (
    ("authenticationFailed" in error && error.authenticationFailed === true) ||
    ("code" in error && error.code === "EAUTH")
  );
}

export function normalizeImapError(error: unknown, verifying = false): Error {
  if (isPermissionRefusal(error) || error instanceof Error && error.message === MAIL_TOO_LARGE) return error;
  if (isRenewalProblem("Microsoft mail", error) ||
      error instanceof Error && error.message === "The mail connection changed. Select the account again.") return new Error(error.message);
  const auth = isSignInRefused(error) ||
    error instanceof Error && (error.message === mailRejected || error.message === "Mail authentication failed.");
  if (auth) return new Error(mailRejected);
  return new Error(verifying ? mailUnavailable : mailUnconfirmed);
}
