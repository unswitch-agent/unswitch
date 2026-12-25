// A link to an email by the ID its sender gave it. It stays true when the email is moved, and Mail on a Mac opens it too.
const LINK = /message:(?:\/\/)?(%3C[^\s"'()<>[\]]+%3E)/i;

/** `<abc@example.test>`, or nothing for anything else. */
export const isMessageId = (value: unknown): value is string => typeof value === "string" && value.length <= 900 && /^<[^<>\s\p{Cc}]+>$/u.test(value);

// Round brackets would end a Markdown link.
export const mailLink = (messageId: string) => `message://${encodeURIComponent(messageId).replace(/[()'!*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)}`;

/** The first email a text links to. */
export function linkedMail(text: string | undefined): string | undefined {
  const [, encoded] = LINK.exec(text ?? "") ?? [];
  if (!encoded) return;
  try {
    const id = decodeURIComponent(encoded);
    return isMessageId(id) ? id : undefined;
  } catch {
    return undefined;
  }
}
