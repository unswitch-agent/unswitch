import { GOOGLE_CALENDAR_SCOPE } from "@shared/calendar-providers";
import type { Connection } from "@shared/types";
import { api } from "@/lib/api";
import type { MessageKey } from "@/lib/i18n";
import { useDirectSignIn } from "./useDirectSignIn";

const authFields = new Set([
  "client_id", "response_type", "redirect_uri", "prompt", "access_type", "state", "scope", "code_challenge", "code_challenge_method",
]);

function validUrl(url: URL) {
  const params = url.searchParams;
  for (const key of params.keys()) {
    if (!authFields.has(key) || params.getAll(key).length !== 1) return false;
  }
  const redirect = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/$/.exec(params.get("redirect_uri") ?? "");
  return url.origin === "https://accounts.google.com" && url.pathname === "/o/oauth2/v2/auth" && !url.hash &&
    !!redirect && Number(redirect[1]) <= 65535 && params.get("response_type") === "code" &&
    /^\d+(?:-[A-Za-z0-9_-]+)?\.apps\.googleusercontent\.com$/.test(params.get("client_id") ?? "") &&
    params.get("scope") === GOOGLE_CALENDAR_SCOPE && params.get("prompt") === "consent select_account" &&
    params.get("access_type") === "offline" && params.get("code_challenge_method") === "S256" &&
    /^[\w-]{43}$/.test(params.get("state") ?? "") && /^[\w-]{43}$/.test(params.get("code_challenge") ?? "");
}

export function useGoogleCalendar(
  enabled: boolean,
  onConnected: (connection: Connection) => void,
  onError: (key: MessageKey) => void,
) {
  return useDirectSignIn(enabled, onConnected, onError, {
    app: "caldav-calendar", failure: "serverAccount.googleCalendarFailed", validUrl,
    status: api.googleCalendarStatus, begin: api.startGoogleCalendar, poll: api.pollGoogleCalendar, cancel: api.cancelGoogleCalendar,
  });
}
