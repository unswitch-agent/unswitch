// Window titles carry status text that changes while the page or document stays the same.
// Only the decorations listed here are ignored. Any other difference is a different document.
const SEPARATORS = [" - ", " — ", " – "];
const UNREAD_PREFIX = /^(?:(?:\(\d{1,4}\+?\)|\[\d{1,4}\+?\]|[•●*🔊🔇🔈🔉])\s+)+/u;
const INBOX_COUNT = /^(inbox|caixa de entrada) \([\d.,]{1,9}\)/i;
const PAGE_STATUS =
  /\s[-–—]\s(?:audio playing|audio muted|memory saver|inactive tab|(?:camera or microphone|camera|microphone) recording|high memory usage(?:\s[-–—]\s[\d.,]+\s?[kmg]b)?)$/i;
const DOCUMENT_STATUS =
  /\s+[-–—]\s+(?:edited|saved(?: to my mac)?|saving(?:…|\.{3})?|autosaved|not saved|editad[oa]|salvo|salvando(?:…|\.{3})?)$/i;

function documentName(title: string, app: string, browser: boolean): string {
  let name = title.trim();
  if (app) {
    // Chrome appends a dash + profile name after its app suffix (` - Google Chrome – Profile` or ` - Google Chrome - Profile`).
    const profileAt = browser
      ? Math.max(...SEPARATORS.map((sep) => name.lastIndexOf(` - ${app}${sep}`)))
      : -1;
    if (profileAt > 0) name = name.slice(0, profileAt);
    else {
      const suffix = SEPARATORS.map((sep) => sep + app).find((item) => name.endsWith(item));
      if (suffix) name = name.slice(0, -suffix.length);
    }
  }
  name = name.replace(browser ? PAGE_STATUS : DOCUMENT_STATUS, "");
  if (browser) name = name.replace(UNREAD_PREFIX, "").replace(INBOX_COUNT, "$1");
  return name.trim();
}

/** True when two titles of one window name the same page or document. Callers still match the window, process and bundle. */
export function sameWindowDocument(
  first: string | undefined,
  second: string | undefined,
  app: string,
  browser: boolean,
): boolean {
  if (first === second) return true;
  if (!first || !second) return false;
  const name = documentName(first, app, browser);
  return name.length > 0 && name === documentName(second, app, browser);
}

/**
 * Live Desktop refusals made before any input is sent, where the permission still holds and only the
 * window moved on. The broker sends errors to the runtime as text, so both sides share these strings.
 */
export const LIVE_TARGET_NOTICES = {
  changed: "That window changed first, so nothing was done.",
  dialog: "A dialog is open in that window, so nothing was done.",
  unfocused: "That window is not in front, so nothing was done.",
} as const;

export function liveTargetNotice(message: string): keyof typeof LIVE_TARGET_NOTICES | undefined {
  if (message.includes(LIVE_TARGET_NOTICES.changed)) return "changed";
  if (message.includes(LIVE_TARGET_NOTICES.dialog)) return "dialog";
  return message.includes(LIVE_TARGET_NOTICES.unfocused) ? "unfocused" : undefined;
}
