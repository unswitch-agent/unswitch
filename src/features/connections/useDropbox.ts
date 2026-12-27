import { DROPBOX_SCOPE } from "@shared/dropbox";
import type { Connection } from "@shared/types";
import { api } from "@/lib/api";
import type { MessageKey } from "@/lib/i18n";
import { isOnHost } from "@/lib/onHost";
import { useDirectSignIn } from "./useDirectSignIn";

const authFields = new Set([
  "client_id", "response_type", "redirect_uri", "token_access_type", "force_reapprove", "state", "scope", "code_challenge", "code_challenge_method",
]);

function validUrl(url: URL) {
  const params = url.searchParams;
  for (const key of params.keys()) {
    if (!authFields.has(key) || params.getAll(key).length !== 1) return false;
  }
  return url.origin === "https://www.dropbox.com" && url.pathname === "/oauth2/authorize" && !url.hash &&
    // Dropbox accepts only the addresses registered for the app. On another device it shows a code instead of returning.
    (isOnHost() ? /^http:\/\/localhost:2878[789]\/dropbox\/callback$/.test(params.get("redirect_uri") ?? "") &&
      /^[\w-]{43}$/.test(params.get("state") ?? "") : !params.has("redirect_uri") && !params.has("state")) &&
    /^[a-z0-9]{15}$/.test(params.get("client_id") ?? "") && params.get("response_type") === "code" &&
    params.get("scope") === DROPBOX_SCOPE && params.get("token_access_type") === "offline" &&
    params.get("force_reapprove") === "true" && params.get("code_challenge_method") === "S256" &&
    /^[\w-]{43}$/.test(params.get("code_challenge") ?? "");
}

export function useDropbox(onConnected: (connection: Connection) => void, onError: (key: MessageKey) => void) {
  return useDirectSignIn<{ alias?: string }>(true, onConnected, onError, {
    app: "dropbox", failure: "dropbox.failed", startFailures: { "ports-busy": "dropbox.portsBusy" }, validUrl,
    status: api.dropboxStatus, begin: api.startDropbox, poll: api.pollDropbox, cancel: api.cancelDropbox, enterCode: api.enterDropboxCode,
  });
}
