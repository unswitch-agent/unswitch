/** How long a sign-in in the browser may take. Somebody may first have to create the account and confirm an email. */
export const SIGN_IN_WAIT_MS = 30 * 60_000;
/** What only follows a sign-in lasts a little longer, so that it never ends first. */
export const SIGN_IN_FOLLOW_MS = SIGN_IN_WAIT_MS + 60_000;
