// What a failed renewal of a saved sign-in means. Most failures pass by themselves, so only a sign-in that no longer works
// asks the person to connect again.
import { asRecord } from "../../shared/record.ts";
import { boundedBody } from "../connectors/bounded-http.ts";
import { isPermissionRefusal } from "./protocol.ts";

type Service = "Dropbox" | "Google Calendar" | "Microsoft mail";
const signInAgain = (service: Service) => `Could not renew ${service} access. Reconnect the account in Connections.`;
const notReached = (service: Service) => `Could not reach ${service}. Check your internet connection and try again.`;

/** The provider ended the saved sign-in, or it was made for another app key or other permissions. */
export class SignInEnded extends Error {}

/** Every provider names a sign-in that ended the same way (RFC 6749, section 5.2). Microsoft has two more names for one
 * that only the person can renew, for example with another verification step. */
const ENDED: readonly unknown[] = ["invalid_grant", "interaction_required", "consent_required"];

/** Nothing else in the reply is kept. */
export async function endedSignIn(response: Response): Promise<boolean> {
  if (response.status !== 400) {
    await response.body?.cancel();
    return false;
  }
  try {
    return ENDED.includes(asRecord(JSON.parse((await boundedBody(response, 64 * 1024)).toString("utf8")))?.error);
  } catch {
    // Not a reply from the provider's sign-in, so it says nothing about the saved one.
    return false;
  }
}

/** Fixed wording. The original error can contain credentials or private addresses. */
export function renewalProblem(service: Service, error: unknown): Error {
  return isPermissionRefusal(error) ? error : new Error(error instanceof SignInEnded ? signInAgain(service) : notReached(service));
}

export const isRenewalProblem = (service: Service, error: unknown): error is Error =>
  error instanceof Error && [signInAgain(service), notReached(service)].includes(error.message);
