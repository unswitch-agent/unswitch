import { MICROSOFT_MAIL_SCOPE } from "@shared/direct-servers";
import type { Connection } from "@shared/types";
import { api } from "@/lib/api";
import type { MessageKey } from "@/lib/i18n";
import { useDirectSignIn } from "./useDirectSignIn";

type MailSignIn = Parameters<typeof api.startMicrosoftMail>[0];

const authFields = new Set([
  "client_id", "response_type", "response_mode", "redirect_uri", "prompt", "state", "scope", "code_challenge", "code_challenge_method",
]);

function validUrl(url: URL, input: MailSignIn) {
  const tenant = input.mailProvider === "outlook" ? "consumers" : "organizations";
  const params = url.searchParams;
  for (const key of params.keys()) {
    if (!authFields.has(key) || params.getAll(key).length !== 1) return false;
  }
  return url.origin === "https://login.microsoftonline.com" && url.pathname === `/${tenant}/oauth2/v2.0/authorize` &&
    !url.hash && params.get("response_type") === "code" && params.get("response_mode") === "query" &&
    !!params.get("client_id") && !!params.get("state") && params.get("scope") === MICROSOFT_MAIL_SCOPE && params.get("prompt") === "select_account" &&
    !!params.get("code_challenge") && params.get("code_challenge_method") === "S256" &&
    /^http:\/\/localhost:\d{1,5}\/microsoft\/mail$/.test(params.get("redirect_uri") ?? "");
}

export function useMicrosoftMail(
  selected: boolean,
  onConnected: (connection: Connection) => void,
  onError: (key: MessageKey) => void,
) {
  return useDirectSignIn(selected, onConnected, onError, {
    app: "imap-mail", failure: "serverAccount.microsoftFailed", validUrl,
    status: api.microsoftMailStatus, begin: api.startMicrosoftMail, poll: api.pollMicrosoftMail, cancel: api.cancelMicrosoftMail,
  });
}
