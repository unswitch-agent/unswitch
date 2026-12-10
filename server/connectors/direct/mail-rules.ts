// Pure direct-mail profile metadata and header/endpoint validators shared between runtime and broker (`F273`).

import { brandCopy, ownPorts } from "../../../shared/brand.ts";
import { isLoopbackHost } from "../../../shared/http-target.ts";
import { MAIL_HEADER_CONTROLS } from "../../../shared/mail-address.ts";

export type DirectMailAppId = "icloud-mail" | "proton-mail" | "yahoo-mail";

export function isDirectMailApp(app: string): app is DirectMailAppId {
  return app === "icloud-mail" || app === "proton-mail" || app === "yahoo-mail";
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

export const MAIL_PROFILES: Record<DirectMailAppId, MailServerProfile> = {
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

export interface MailEndpointInputs {
  imapHost?: string;
  imapPort?: number;
  smtpHost?: string;
  smtpPort?: number;
}

export function resolveMailEndpoints(app: DirectMailAppId, secret: MailEndpointInputs) {
  if (!Object.hasOwn(MAIL_PROFILES, app)) throw new Error(`Unsupported mail app: ${String(app)}`);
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
