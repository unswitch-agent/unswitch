import { inferCalendarProvider, isCalendarProvider, parseCalendarAddress, resolveCalendarUrl } from "../../../shared/calendar-providers.ts";
import { isMicrosoftMail, resolveDirectServers } from "../../../shared/direct-servers.ts";
import { parseSafeRecipients } from "../../../shared/mail-address.ts";
import { assertCalDavBase } from "./caldav-url.ts";

function calendarSettings(email: string, raw: Record<string, unknown>, stored: boolean) {
  const { calendarProvider, calendarUsername, caldavUrl } = raw;
  if ((calendarProvider !== undefined && !isCalendarProvider(calendarProvider)) ||
      (caldavUrl !== undefined && typeof caldavUrl !== "string")) throw new Error("Check the calendar provider and server address.");
  if (calendarProvider === "google") throw new Error("Use Google sign-in to connect this calendar.");
  // An independent calendar may use an email address from any mail provider for its login.
  if (calendarProvider === "fastmail" || calendarProvider === "yahoo") {
    const inferred = inferCalendarProvider(email);
    if (inferred !== "custom" && calendarProvider !== inferred) {
      throw new Error("Choose the calendar service that matches your email address.");
    }
  }
  if (calendarUsername !== undefined && (calendarProvider !== "nextcloud" || typeof calendarUsername !== "string" ||
      calendarUsername.length > 255 || /[\p{Cc}\p{Cf}:\\/]/u.test(calendarUsername))) throw new Error("Check the Nextcloud username.");
  // Preserve older custom paths while denying OAuth-only hosts to stored passwords too.
  const url = stored && (!calendarProvider || calendarProvider === "custom")
    ? parseCalendarAddress(caldavUrl).href : resolveCalendarUrl(calendarProvider ?? "custom", caldavUrl, email);
  return { calendarProvider, calendarUsername: calendarUsername?.trim() || undefined, caldavUrl: assertCalDavBase(url) };
}

/** The runtime and the broker independently validate the same enrollment shape. */
export function serverSettings(app: "imap-mail" | "caldav-calendar", raw: Record<string, unknown>, stored = false) {
  const email = typeof raw.email === "string" ? raw.email.trim().toLowerCase() : "";
  const password = typeof raw.password === "string" ? raw.password : "";
  if (!email || email.length > 254 || /[\s,<>":;\\]/.test(email) || parseSafeRecipients(email, "account", true)[0]?.address !== email) {
    throw new Error("Enter a valid account email address.");
  }
  if (!password.trim() || password.length > 1024 || /[\r\n\0]/.test(password)) {
    throw new Error("Enter the password for this app.");
  }
  if (app === "caldav-calendar") {
    return { email, password, ...calendarSettings(email, raw, stored) };
  }
  for (const key of ["imapHost", "smtpHost", "mailProvider"]) {
    if (raw[key] !== undefined && typeof raw[key] !== "string") throw new Error("Check your mail server settings.");
  }
  for (const key of ["imapPort", "smtpPort"]) {
    if (raw[key] !== undefined && typeof raw[key] !== "number") throw new Error("Check your mail server ports.");
  }
  const profile = resolveDirectServers({
    email, mailProvider: typeof raw.mailProvider === "string" ? raw.mailProvider : undefined,
    imapHost: typeof raw.imapHost === "string" ? raw.imapHost : undefined,
    smtpHost: typeof raw.smtpHost === "string" ? raw.smtpHost : undefined,
    imapPort: typeof raw.imapPort === "number" ? raw.imapPort : undefined,
    smtpPort: typeof raw.smtpPort === "number" ? raw.smtpPort : undefined,
  });
  if (isMicrosoftMail(profile.mailProvider)) throw new Error("Use Microsoft sign-in for Outlook mail.");
  if (profile.mailProvider === "gmail") {
    const appPassword = password.replaceAll(" ", "");
    if (!/^[a-zA-Z0-9]{16}$/.test(appPassword)) throw new Error("Enter the 16-character Google app password.");
    return { ...profile, email, password: appPassword };
  }
  return { ...profile, email, password };
}
