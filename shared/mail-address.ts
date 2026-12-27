// This is the mailbox representation used for both review and SMTP delivery.
export interface Mailbox { name: string; address: string }

const addressPattern = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;
const forbiddenName = /[()[\]\\@:;,"<>]/;
export const MAIL_HEADER_CONTROLS = /[\x00-\x1f\x7f-\x9f]/;
const controls = MAIL_HEADER_CONTROLS;

export function parseSafeRecipients(raw: unknown, field: string, required = false): Mailbox[] {
  const parts = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : raw == null ? [] : [raw];
  const result: Mailbox[] = [];
  for (const part of parts) {
    let name: string, address: string;
    if (typeof part === "string") {
      if (controls.test(part)) throw new Error(`Invalid ${field}: line breaks and control characters are not allowed.`);
      if (/[:;]/.test(part)) throw new Error(`Invalid ${field}: address group syntax is not allowed.`);
      const item = part.trim();
      if (!item) continue;
      const named = /^([^<>]+)<([^<>]+)>$/u.exec(item);
      name = named?.[1]?.trim() ?? "";
      address = named?.[2] ?? item;
    } else if (part && typeof part === "object" && typeof part.name === "string" && typeof part.address === "string") {
      name = part.name;
      address = part.address;
    } else throw new Error(`Invalid email address in ${field}.`);
    if (controls.test(name) || controls.test(address) || forbiddenName.test(name) || !addressPattern.test(address)) {
      throw new Error(`Invalid email address in ${field}.`);
    }
    result.push({ name, address });
  }
  if (required && !result.length) throw new Error(`Provide at least one valid recipient email address in ${field}.`);
  return result;
}

export function formatRecipients(list: readonly Mailbox[]): string {
  return list.map(({ name, address }) => name ? `${name} <${address}>` : address).join(", ");
}

/** The first part of a line of addresses that `parseSafeRecipients` refuses, as it was written. */
export function refusedRecipient(line: string): string | undefined {
  return line.split(",").find(part => {
    try { return !parseSafeRecipients(part, "recipients"); } catch { return true; }
  })?.trim();
}

/** One person the way `parseSafeRecipients` takes them. Marks it refuses in a name are left out, and so is a name that could pass for an address. */
export function writtenRecipient(name: string, address: string): string {
  const plain = name.includes("@") ? "" : name.split(forbiddenName).join(" ").replace(/\s+/g, " ").trim();
  return plain ? `${plain} <${address}>` : address;
}

/** Normalizes a single bare email address (no display name, commas, or controls), or returns null. */
export function normalizeRecipientEmail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 320 || controls.test(trimmed) || /[,:;<>]/.test(trimmed)) return null;
  if (!addressPattern.test(trimmed)) return null;
  return trimmed.toLowerCase();
}

export function smtpReceipt(
  info: { messageId: string; accepted: (string | { address: string })[]; rejected: (string | { address: string })[] },
  visible: readonly Mailbox[], blind: readonly Mailbox[],
) {
  // SMTP local parts may be case sensitive. DNS domain names are case insensitive.
  const key = (address: string) => address.replace(/@.+$/, domain => domain.toLowerCase());
  const keys = (list: typeof info.accepted) => new Set(list.map(item => key(typeof item === "string" ? item : item.address)));
  const accepted = keys(info.accepted), rejected = keys(info.rejected);
  const visibleStatus = { accepted: [] as string[], rejected: [] as string[], unconfirmed: [] as string[] };
  const blindStatus = { accepted: 0, rejected: 0, unconfirmed: 0 };
  const seen = new Set<string>();
  for (const [hidden, recipients] of [[false, visible], [true, blind]] as const) {
    for (const { address } of recipients) {
      const id = key(address);
      if (seen.has(id)) continue;
      seen.add(id);
      const status = accepted.has(id) && !rejected.has(id) ? "accepted" : rejected.has(id) && !accepted.has(id) ? "rejected" : "unconfirmed";
      if (hidden) blindStatus[status]++;
      else visibleStatus[status].push(address);
    }
  }
  return { messageId: info.messageId, visible: visibleStatus, blind: blindStatus };
}
