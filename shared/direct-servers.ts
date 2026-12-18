/** Fixed public provider settings. Resolve locally so typing an address never contacts a third party. */
export const MAIL_PRESETS = {
  gmail: { imapHost: "imap.gmail.com", imapPort: 993, smtpHost: "smtp.gmail.com", smtpPort: 465 },
  outlook: { imapHost: "outlook.office365.com", imapPort: 993, smtpHost: "smtp-mail.outlook.com", smtpPort: 587 },
  microsoft365: { imapHost: "outlook.office365.com", imapPort: 993, smtpHost: "smtp.office365.com", smtpPort: 587 },
} as const;
export type MailProvider = keyof typeof MAIL_PRESETS | "custom";

/** The broker and the browser agree on the only scopes requested for direct Microsoft mail. */
export const MICROSOFT_MAIL_PERMISSIONS = ["IMAP.AccessAsUser.All", "SMTP.Send"] as const;
export const MICROSOFT_MAIL_SCOPE = ["offline_access", ...MICROSOFT_MAIL_PERMISSIONS.map(p => "https://outlook.office.com/" + p)].join(" ");

export function isMicrosoftMail(value: unknown): value is "outlook" | "microsoft365" {
  return value === "outlook" || value === "microsoft365";
}

export function inferMailProvider(email: string): MailProvider {
  const domain = email.trim().toLowerCase().split("@");
  if (domain.length !== 2) return "custom";
  const suffix = domain[1];
  if (!suffix) return "custom";
  if (suffix === "gmail.com" || suffix === "googlemail.com") return "gmail";
  if (["outlook.com", "hotmail.com", "live.com", "msn.com"].includes(suffix)) return "outlook";
  if (suffix.endsWith(".onmicrosoft.com")) return "microsoft365";
  return "custom";
}

export function isMailProvider(value: unknown): value is MailProvider {
  return value === "custom" || value === "gmail" || isMicrosoftMail(value);
}

type MailServerInput = { email?: string; mailProvider?: string; imapHost?: string; imapPort?: number; smtpHost?: string; smtpPort?: number };

function mailHost(value?: string) {
  const host = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!host || host.length > 253 || !host.includes(".") || !/[a-z]$/.test(host) ||
      host.split(".").some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
      /\.(?:localhost|local|internal|lan|home|arpa|onion)$/.test(host)) {
    throw new Error("Enter a public mail server hostname without a port, protocol or path.");
  }
  return host;
}

/** Revalidate at the broker before opening sockets. DNS and TLS are checked separately on every connection. */
export function resolveDirectServers(input: MailServerInput): Required<Omit<MailServerInput, "email" | "mailProvider">> & { mailProvider: MailProvider } {
  const inferred = inferMailProvider(input.email ?? "");
  const mailProvider = input.mailProvider ?? inferred;
  if (!isMailProvider(mailProvider) || (inferred !== "custom" && mailProvider !== inferred)) {
    throw new Error("Choose the mail service that matches your email address.");
  }
  if (mailProvider !== "custom") {
    const preset = MAIL_PRESETS[mailProvider];
    if ((input.imapHost !== undefined && mailHost(input.imapHost) !== preset.imapHost) ||
        (input.smtpHost !== undefined && mailHost(input.smtpHost) !== preset.smtpHost) ||
        (input.imapPort !== undefined && input.imapPort !== preset.imapPort) ||
        (input.smtpPort !== undefined && input.smtpPort !== preset.smtpPort)) throw new Error("The mail settings do not match the provider.");
    return { mailProvider, ...preset };
  }
  const imapHost = mailHost(input.imapHost);
  const smtpHost = mailHost(input.smtpHost);
  const imapPort = input.imapPort ?? 993;
  const smtpPort = input.smtpPort ?? 587;
  if (imapPort !== 993 || (smtpPort !== 465 && smtpPort !== 587)) throw new Error("Use IMAP port 993 and SMTP port 465 or 587.");
  for (const preset of Object.values(MAIL_PRESETS)) {
    if ([imapHost, smtpHost].some(host => host === preset.imapHost || host === preset.smtpHost)) {
      throw new Error("Select Gmail or Microsoft to use its mail servers.");
    }
  }
  return { mailProvider, imapHost, imapPort, smtpHost, smtpPort };
}
