import { LOCAL_USER, user } from "../../store/db.ts";
import { commitPermission, withdrawCredentialOwner } from "../../store/permission-commit.ts";
// Broker-backed Composio Connect OAuth sign-in & status cache.
//
// All Composio OAuth tokens, client registration, loopback callbacks, and token renewals live
// exclusively inside the outside Vault Broker (`server/broker/composio.ts`).

import type { SignInState } from "../../../shared/types.ts";
import { getBrokerClient } from "../../broker/client.ts";
import { classifyFailure, registerSignIn, SignInExpired, signInSettled } from "../../engine/renewal.ts";
import { scrubLogMessage } from "../../store/private.ts";
import { CONNECT_URL } from "./constants.ts";
import { resetComposioDisclosurePolicy } from "./policy.ts";

export { CONNECT_URL };
/** Where a person manages their Composio account and connected apps. */
export const CONNECT_DASHBOARD = "https://connect.composio.dev";

let brokerComposioCache: { signedIn: boolean; expiresAt?: number | null } = {
  signedIn: false,
};

/** Refreshes non-secret Composio auth status from the outside Vault Broker. */
export async function syncComposioStatusFromBroker(): Promise<void> {
  const status = await getBrokerClient()
    .call<{ signedIn: boolean; expiresAt?: number | null }>("composio.status")
    .catch((): { signedIn: boolean; expiresAt?: number | null } => ({ signedIn: false }));
  brokerComposioCache = { signedIn: Boolean(status.signedIn), expiresAt: status.expiresAt };
}

export function connectSignedIn(): boolean {
  return !user(LOCAL_USER).composioSignOutPending && brokerComposioCache.signedIn;
}

const resetHooks: (() => Promise<void> | void)[] = [];

/** Registers a hook (such as dropping the active tool cache) called on fresh sign-in or sign-out. */
export function onComposioAuthReset(hook: () => Promise<void> | void): void {
  resetHooks.push(hook);
}

async function runResetHooks(): Promise<void> {
  for (const hook of resetHooks) await hook();
}

registerSignIn({
  id: "composio",
  name: "Composio",
  expiresAt: () => (brokerComposioCache.signedIn ? (brokerComposioCache.expiresAt ?? null) : undefined),
  renew: async () => {
    try {
      await getBrokerClient().call("composio.renew");
      await syncComposioStatusFromBroker();
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      await syncComposioStatusFromBroker();
      if (text === "network_retry") throw new Error("The network request to renew the Composio sign-in did not get through.");
      if (text === "sign_in_expired") throw new SignInExpired("Composio asked for a new sign-in.");
      if (classifyFailure(text) !== "other") throw err;
      console.warn("[sign-in] Composio renewal ahead of the request did not work:", scrubLogMessage(text));
    }
  },
});

export async function startConnectSignIn(update: (patch: Partial<SignInState>) => void, signal: AbortSignal): Promise<void> {
  if (user(LOCAL_USER).composioSignOutPending) await signOutConnect();
  try {
    await getBrokerClient().call(
      "composio.startSignIn",
      {},
      {
        signal,
        onEvent: (ev) => {
          if (ev && typeof ev === "object") update(ev as Partial<SignInState>);
        },
      },
    );
  } finally {
    await syncComposioStatusFromBroker().catch(() => undefined);
  }
  await runResetHooks();
  signInSettled("composio");
}

export async function signOutConnect(): Promise<void> {
  const state = user(LOCAL_USER);
  brokerComposioCache = { signedIn: false };
  await withdrawCredentialOwner({
    revokeRuntime: async () => {
      commitPermission(state, { composioSignOutPending: true }, { composioSignOutPending: true });
      resetComposioDisclosurePolicy(LOCAL_USER);
      await runResetHooks();
    },
    eraseVault: async () => {
      await getBrokerClient().call("composio.signOut");
    },
  });
  commitPermission(state, { composioSignOutPending: undefined });
  signInSettled("composio");
}
