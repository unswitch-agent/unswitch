import type { Context } from "hono";
import { asRecord } from "../../shared/record.ts";
import { UBER_SIGN_IN_ERRORS } from "../../shared/uber.ts";
import { getBrokerClient } from "../../server/broker/client.ts";
import {
  matchesReadVersion, pluginReadPolicy, readPolicyVersion, revokePluginReads, setPluginReadPolicy,
} from "../../server/connectors/plugin-consent.ts";
import type { UberConnection } from "../../server/connectors/uber-review.ts";
import { createAsyncQueue } from "../../server/core/async-lock.ts";
import { commitPluginSettings, extensionEnrollment, hasActiveExtension, publishExtensions } from "../../server/core/plugins.ts";
import { commitSignedBrokerAction } from "../../server/security/gate.ts";
import { generation, isResetting, LOCAL_USER, user } from "../../server/store/db.ts";
import { withdrawCredentialOwner } from "../../server/store/permission-commit.ts";
import type { UberStatus } from "./types.ts";

const uid = LOCAL_USER;
const id = "uber";
const serialize = createAsyncQueue();
let verified: UberConnection | undefined;
let setup: UberStatus["setup"];
let pending: AbortController | undefined;
const settings = () => user(uid).pluginSettings[id];
const enabled = () => !isResetting() && hasActiveExtension(uid, id);

function matches(active?: UberConnection | null): active is UberConnection {
  const saved = settings();
  return !!active?.enrollment && !!active.accountId && enabled() &&
    saved?.enrollment === active.enrollment && saved.accountId === active.accountId;
}

export function currentConnection() {
  return matches(verified) ? verified : undefined;
}

export function status(): UberStatus {
  const active = currentConnection();
  return active ? {
    connected: true, profile: active.profile, label: active.label, external: active.external,
    readPolicy: pluginReadPolicy(uid, id), readVersion: readPolicyVersion(uid, id),
  } : { connected: false, readPolicy: "each", ...(enabled() && setup ? { setup } : {}) };
}

function failure(error: unknown): UberStatus["setup"] {
  const message = error instanceof Error ? error.message : "";
  // Only exact, public reason codes may cross into status. Never expose
  // browser exception details, private URLs or response bodies.
  const code = UBER_SIGN_IN_ERRORS.find(reason => message === "Uber: " + reason) ??
    (message === "Uber: unsupported" ? "unsupported" : message === "Uber: unavailable" ? "unavailable" : "failed");
  return { phase: "error", code };
}

// Start on Add, before the plugin registry flips its enabled flag. No sign-in
// window or Uber request is permitted by installation alone.
export function prepare() {
  if (pending || currentConnection() || isResetting()) return;
  const owner = pending = new AbortController();
  setup = { phase: "installing" };
  void getBrokerClient().call<boolean>("uber.prepare", {}, {
    signal: owner.signal,
    onEvent: event => {
      const percent = asRecord(event)?.percent;
      if (pending === owner && typeof percent === "number" && percent >= 0 && percent <= 100) {
        setup = { phase: "installing", percent };
      }
    },
  }).then(ready => {
    if (!ready) throw new Error("Uber: unavailable");
    if (pending === owner) setup = { phase: "ready" };
  }).catch(error => {
    if (pending === owner) setup = failure(error);
  }).finally(() => {
    if (pending === owner) pending = undefined;
  });
}

export function retrySetup() {
  return serialize(async () => {
    if (!enabled() || pending || currentConnection()) return false;
    prepare();
    return true;
  });
}

export function dispatchPolicyKey() {
  const active = currentConnection();
  return JSON.stringify([active?.enrollment, active?.accountId, status().readPolicy, settings()?.readGrantId]);
}

// The broker checks the local encrypted file, without making an Uber request.
async function verify() {
  const saved = settings()?.enrollment;
  if (!enabled() || !saved) return;
  const revision = extensionEnrollment(uid, id);
  const active = await getBrokerClient().call<UberConnection | null>("uber.status").catch(() => null);
  if (revision !== extensionEnrollment(uid, id) || settings()?.enrollment !== saved) return;
  verified = matches(active) ? active : undefined;
  return verified;
}

export function verifyConnection() {
  return serialize(verify);
}

async function withdraw() {
  pending?.abort();
  pending = undefined;
  setup = undefined;
  verified = undefined;
  await withdrawCredentialOwner({
    revokeRuntime: () => {
      const clear = { enrollment: undefined, accountId: undefined };
      commitPluginSettings(uid, id, clear, clear);
      revokePluginReads(uid, id);
    },
    eraseVault: () => getBrokerClient().call("uber.disconnect"),
  });
}

export function disconnect() {
  return serialize(async () => {
    await withdraw();
    if (enabled()) prepare();
  });
}

export function restoreConnection() {
  return serialize(async () => {
    verified = undefined;
    const active = await getBrokerClient().call<UberConnection | null>("uber.status").catch(() => undefined);
    // Leave existing grants inert while the vault is unavailable. Only a
    // successful local broker check can restore or retire an enrollment.
    if (active === undefined) return;
    if (matches(active)) verified = active;
    else if (active || settings()?.enrollment) await withdraw();
  });
}

function activate(active: UberConnection) {
  commitPluginSettings(uid, id, { enrollment: active.enrollment, accountId: active.accountId, readPolicy: "each" });
  verified = active;
  setup = undefined;
  publishExtensions(uid);
}

// Never hold the settings lock while the user is in the separate Uber window.
// Disconnect, removal and reset cancel the broker job and invalidate late replies.
function startSignIn(token: string, valid: () => boolean) {
  const owner = pending = new AbortController();
  setup = { phase: "waiting" };
  void getBrokerClient().call<UberConnection>("uber.signIn", { token }, { signal: owner.signal })
    .then(active => serialize(async () => {
      if (pending !== owner) return;
      if (!valid() || !active?.enrollment || !active.accountId || active.external !== false) throw new Error("Uber: failed");
      activate(active);
      pending = undefined;
    }))
    .catch(error => serialize(async () => {
      if (pending !== owner) return;
      try { await withdraw(); }
      finally { setup = failure(error); }
    })).catch(() => { setup = { phase: "error", code: "failed" }; });
}

export function connect(c: Context, profile?: string) {
  const start = generation(uid);
  let revision = extensionEnrollment(uid, id);
  const valid = () => enabled() && generation(uid) === start && extensionEnrollment(uid, id) === revision;
  return serialize(async () => {
    if (!valid() || (pending && (!profile || setup?.phase === "waiting")) || await verify() || !valid()) return false;
    // Remove stale enrollments and chat grants before reading the new CLI session.
    const removing = withdraw();
    // Runtime revocation runs synchronously before broker cleanup begins.
    revision = extensionEnrollment(uid, id);
    await removing;
    if (!valid()) return false;
    try {
      await commitSignedBrokerAction(c, true);
      if (!valid()) throw new Error("Uber: failed");
      if (!profile) {
        const token = c.get("uberSignIn");
        if (!token) throw new Error("Uber: failed");
        startSignIn(token, valid);
      } else {
        const active = c.get("uberConnection");
        if (!active?.enrollment || !active.accountId || active.profile !== profile) throw new Error("Uber: failed");
        activate(active);
      }
      return true;
    } catch (err) {
      await withdraw();
      throw err;
    }
  });
}

export function setPolicy(policy: UberStatus["readPolicy"], version: unknown) {
  return serialize(async () => {
    if (!enabled() || !matchesReadVersion(uid, id, policy, version)) return false;
    if (policy !== "each" && (!await verify() || !matchesReadVersion(uid, id, policy, version))) return false;
    setPluginReadPolicy(uid, id, policy);
    return true;
  });
}
