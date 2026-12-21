// Only the broker knows the OAuth credentials. A saved read grant belongs to
// one completed sign-in and cannot authorize a different vault enrollment.
import { matchesReadVersion, readPolicyVersion, setPluginReadPolicy } from "../../server/connectors/plugin-consent.ts";
import { getBrokerClient } from "../../server/broker/client.ts";
import { commitPluginSettings, extensionEnrollment, hasActiveExtension, lookupDisclosureGranted, publishExtensions, setLookupDisclosure } from "../../server/core/plugins.ts";
import { clearScheduledAccess, setScheduledReadChoice } from "../../server/schedules/connectors.ts";
import { emit, generation, isResetting, LOCAL_USER, user } from "../../server/store/db.ts";
import { withdrawCredentialOwner } from "../../server/store/permission-commit.ts";
import { asRecord } from "../../shared/record.ts";
import type { OpenBudgetStatus } from "./types.ts";

const uid = LOCAL_USER;
const id = "openbudget";
let verified: string | undefined;
let pending: AbortController | undefined;
let failed = false;

const settings = () => user(uid).pluginSettings[id];
const enabled = () => !isResetting() && hasActiveExtension(uid, id);

export function currentConnection() {
  return enabled() && settings()?.enrollment === verified ? verified : undefined;
}

export function status(): OpenBudgetStatus {
  const connected = Boolean(currentConnection());
  return {
    connected,
    ...(connected ? { readVersion: readPolicyVersion(uid, id) } : {}),
    readPolicy: connected && settings()?.readPolicy === "allow" ? "allow" : "each",
    // Banking grants from earlier versions never authorize investment reads.
    investmentReadPolicy: connected && settings()?.investmentReadPolicy === "allow" ? "allow" : "each",
    disclosurePolicy: lookupDisclosureGranted(user(uid), id, currentConnection()) ? "trust" : "ask",
    signIn: pending ? "waiting" : failed ? "failed" : "idle",
  };
}

async function vaultEnrollment(): Promise<string | undefined> {
  const result = await getBrokerClient().call<{ signedIn: boolean; enrollment?: string }>("openbudget.status");
  return result.signedIn === true && typeof result.enrollment === "string" && result.enrollment ? result.enrollment : undefined;
}

const savedEnrollment = () => {
  const value = settings()?.enrollment;
  return typeof value === "string" && value ? value : undefined;
};

export async function verifyConnection() {
  const saved = savedEnrollment();
  if (!enabled() || !saved) return;
  const revision = extensionEnrollment(uid, id);
  // A failed lookup is not a sign-out. Keep the saved sign-in: the vault checks it again before every read.
  const active = await vaultEnrollment().catch(() => saved);
  if (!enabled() || extensionEnrollment(uid, id) !== revision || settings()?.enrollment !== saved) return;
  verified = active === saved ? active : undefined;
  return verified;
}

/** Never restore an orphaned sign-in after lost settings or an interrupted removal. */
export async function restoreConnection() {
  verified = undefined;
  const active = await vaultEnrollment().catch(() => enabled() ? savedEnrollment() : undefined);
  if (active && enabled() && settings()?.enrollment === active) verified = active;
  else if (active) await disconnect();
  else if (!enabled() && settings()?.enrollment) revoke();
}

export async function setPolicy(policy: OpenBudgetStatus["readPolicy"], key: "readPolicy" | "investmentReadPolicy", readVersion: unknown, commit: () => Promise<void>) {
  const current = () => enabled() && matchesReadVersion(uid, id, policy, readVersion);
  if (!current()) return false;
  if (policy === "allow" && (!await verifyConnection() || !current())) return false;
  await commit();
  if (!current()) return false;
  setPluginReadPolicy(uid, id, policy, key);
  return true;
}

export function cancelSignIn() {
  pending?.abort();
  pending = undefined;
  failed = false;
}

export async function setDisclosurePolicy(policy: OpenBudgetStatus["disclosurePolicy"], readVersion?: unknown) {
  if (policy === "ask") {
    setLookupDisclosure(uid, id);
    return true;
  }
  const current = () => enabled() && matchesReadVersion(uid, id, "allow", readVersion);
  if (!current()) return false;
  const target = await verifyConnection();
  if (!target || !current()) return false;
  setLookupDisclosure(uid, id, target);
  return true;
}

function revoke() {
  verified = undefined;
  const clear = { enrollment: undefined, readPolicy: undefined, investmentReadPolicy: undefined,
    disclosurePolicy: undefined, disclosureTrustEnrollment: undefined };
  commitPluginSettings(uid, id, clear, clear);
  if (clearScheduledAccess(user(uid), id)) emit(uid, { type: "settings", settings: user(uid).settings });
}

export async function disconnect() {
  cancelSignIn();
  await withdrawCredentialOwner({
    revokeRuntime: revoke,
    eraseVault: () => getBrokerClient().call("openbudget.disconnect"),
    cleanup: () => { publishExtensions(uid); },
  });
}

/** `again` replaces a connected sign-in. The current one keeps working until the new one is complete. */
export function startSignIn(again = false): Promise<string> {
  const previous = currentConnection();
  if (!enabled() || pending || (previous && !again)) throw new Error("OpenBudget cannot start another sign-in.");
  if (!previous && (settings()?.enrollment || settings()?.readPolicy || settings()?.investmentReadPolicy || settings()?.disclosurePolicy)) revoke();
  const owner = pending = new AbortController();
  failed = false;
  const start = generation(uid);
  const current = () => pending === owner && !owner.signal.aborted && generation(uid) === start && enabled();
  // Return only the authorization address. The broker owns the loopback
  // callback, verifies state and finishes the token exchange in the background.
  return new Promise<string>((resolve, reject) => {
    let issued = false;
    const finish = async () => {
      await getBrokerClient().call("openbudget.start", {}, {
        signal: owner.signal,
        onEvent: event => {
          const step = asRecord(event);
          if (!current() || issued || step?.status !== "waiting" || typeof step.url !== "string") return;
          const url = URL.parse(step.url);
          if (url?.origin !== "https://api.openbudget.sh" || url.pathname !== "/api/openbudget/auth/mcp/authorize" || url.username || url.password) {
            owner.abort();
            return;
          }
          issued = true;
          resolve(url.href);
        },
      });
      if (!issued || !current()) return;
      const enrollment = await vaultEnrollment();
      if (!enrollment || !current()) return;
      if (enrollment === previous) return;
      const next = { enrollment, readPolicy: "each", investmentReadPolicy: "each" };
      commitPluginSettings(uid, id, next, next);
      setScheduledReadChoice(user(uid), id, "inherit");
      verified = enrollment;
      publishExtensions(uid);
    };
    const done = () => {
      if (pending === owner) {
        pending = undefined;
        failed = !currentConnection() || currentConnection() === previous;
      }
      if (!issued) reject(new Error("OpenBudget sign-in did not finish."));
    };
    void finish().then(done, done);
  });
}
