import { asRecord } from "../../shared/record.ts";
import { getBrokerClient } from "../../server/broker/client.ts";
import { matchesReadVersion, pluginReadPolicy, readPolicyVersion, revokePluginReads, setPluginReadPolicy } from "../../server/connectors/plugin-consent.ts";
import { createAsyncQueue } from "../../server/core/async-lock.ts";
import { commitPluginSettings, extensionEnrollment, hasActiveExtension, publishExtensions } from "../../server/core/plugins.ts";
import { generation, isResetting, LOCAL_USER as uid, user } from "../../server/store/db.ts";
import { withdrawCredentialOwner } from "../../server/store/permission-commit.ts";
import type { SignalAccount, SignalSetup, SignalStatus } from "./types.ts";

const serialize = createAsyncQueue();
const settings = () => user(uid).pluginSettings.signal ?? {};
const enabled = () => !isResetting() && hasActiveExtension(uid, "signal");
let linking: AbortController | undefined;
let setup: SignalSetup | undefined;
let verified: string | undefined;
let installed = false;
let supported = true;
let problem = false;
let selection = 0;

function validAccount(id: unknown, label: unknown): SignalAccount | undefined {
  if (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id) ||
      typeof label !== "string" || !/^Signal (?:•••• \d{4} · )?[a-f0-9]{8}$/.test(label) || !label.endsWith(id.slice(0, 8))) return;
  return { id, label };
}

export function selected() {
  if (!enabled()) return;
  const { accountId, label, enrollment } = settings();
  if (enrollment !== verified) return;
  return validAccount(accountId, label);
}

export function signalTarget() {
  return verified ? { enrollment: verified } : {};
}

// Stable across a remembered approval, fresh even when a user reselects the same account.
export const selectionIdentity = () => selection;

export function status(includeQr = false): SignalStatus {
  const account = selected();
  return {
    connected: !!account, accounts: account ? [account] : [],
    readPolicy: account ? pluginReadPolicy(uid, "signal") : "each",
    ...(account ? { readVersion: readPolicyVersion(uid, "signal") } : {}),
    ...(verified && account ? { managed: true } : {}),
    ...(installed ? { installed: true } : {}),
    ...(!supported ? { unsupported: true } : {}),
    ...(problem ? { problem: true } : {}),
    ...(setup && enabled() ? { setup: !includeQr && setup.phase === "pairing" ? { phase: "pairing" } : setup } : {}),
  };
}

function select(account?: SignalAccount, enrollment?: string) {
  const clear = { accountId: undefined, label: undefined, enrollment: undefined };
  selection++;
  if (account) {
    revokePluginReads(uid, "signal");
    commitPluginSettings(uid, "signal", { accountId: account.id, label: account.label, enrollment }, clear);
  } else {
    try { commitPluginSettings(uid, "signal", clear, clear); }
    finally { revokePluginReads(uid, "signal"); }
  }
  verified = enrollment;
  problem = false;
  setup = undefined;
  publishExtensions(uid);
}

async function remove(force = false) {
  const managed = force || !!linking || !!verified || settings().enrollment !== undefined;
  linking?.abort();
  linking = undefined;
  verified = undefined;
  setup = undefined;
  if (!managed) return select();
  await withdrawCredentialOwner({
    revokeRuntime: () => select(),
    eraseVault: () => getBrokerClient().call("signal.disconnect"),
  });
}

export const disconnect = () => serialize(() => remove());

export async function setPolicy(policy: SignalStatus["readPolicy"], signal: AbortSignal, revision: number, readVersion: unknown) {
  const account = selected();
  const current = () => !signal.aborted && revision === extensionEnrollment(uid, "signal") &&
    matchesReadVersion(uid, "signal", policy, readVersion);
  if (!account || !current()) return false;
  const start = generation(uid);
  const previous = selection;
  // Returning to per-request approval must still work when the device is offline.
  if (policy !== "each") {
    if (verified) {
      const device = await getBrokerClient().call<{
        locked?: boolean; orphan?: boolean; enrollment?: string; accountId?: string;
      }>("signal.status", {}, { signal });
      if (device.locked || device.orphan || device.enrollment !== verified || device.accountId !== account.id) return false;
    } else {
      const accounts = await getBrokerClient().call<SignalAccount[]>("http.signalAccounts", {}, { signal });
      if (!accounts.some(a => a.id === account.id && a.label === account.label)) return false;
    }
  }
  return serialize(async () => {
    if (generation(uid) !== start || previous !== selection || selected()?.id !== account.id || !current()) return false;
    setPluginReadPolicy(uid, "signal", policy);
    return true;
  });
}

export async function restore() {
  selection++;
  verified = undefined;
  const current = await getBrokerClient().call<{
    supported?: boolean; installed?: boolean; locked?: boolean; orphan?: boolean; enrollment?: string; accountId?: string;
  }>("signal.status");
  if (current.locked) return;
  supported = !!current.supported;
  installed = !!current.installed;
  const { accountId, label, enrollment } = settings();
  if (current.orphan || current.enrollment || enrollment !== undefined) {
    if (!current.orphan && enabled() && current.enrollment && current.enrollment === enrollment &&
        current.accountId === accountId && validAccount(accountId, label)) verified = current.enrollment;
    else await serialize(() => remove(true));
  }
}

export async function resume() {
  const account = selected();
  const enrollment = verified;
  if (!enrollment || !account) return;
  try {
    await getBrokerClient().call("signal.resume", { enrollment, accountId: account.id });
    if (verified === enrollment) problem = false;
  } catch {
    if (verified === enrollment) problem = true;
  }
}

function progress(event: unknown) {
  const data = asRecord(event);
  if (data?.phase === "installing" && typeof data.percent === "number") {
    setup = { phase: "installing", percent: data.percent };
    installed = data.percent === 100;
  } else if (data?.phase === "pairing" && typeof data.uri === "string") {
    setup = { phase: "pairing", uri: data.uri };
  }
}

// Do not hold the settings lock across a large download or while waiting for a phone.
export const beginSetup = () => serialize(async () => {
  if (!enabled() || linking || selected() || !supported || settings().enrollment !== undefined) return false;
  const start = generation(uid);
  const controller = linking = new AbortController();
  setup = { phase: "installing", percent: installed ? 100 : 0 };
  void getBrokerClient().call<SignalAccount & { enrollment: string }>("signal.link", {}, {
    signal: controller.signal, onEvent: event => { if (linking === controller) progress(event); },
  }).then(result => serialize(async () => {
    if (linking !== controller) return;
    const account = validAccount(result.id, result.label);
    if (!enabled() || generation(uid) !== start || !account || !result.enrollment) throw new Error("Signal setup changed.");
    select(account, result.enrollment);
    linking = undefined;
  })).catch(() => serialize(async () => {
    if (linking !== controller) return;
    try { await remove(true); }
    catch { problem = true; }
    setup = { phase: "error" };
  }));
  return true;
});

export async function discover(signal: AbortSignal, accountId?: string) {
  const allowed = () => enabled() && !linking && !verified && settings().enrollment === undefined;
  if (!allowed()) throw new Error("Signal is unavailable.");
  const start = generation(uid);
  const previous = extensionEnrollment(uid, "signal");
  const accounts = await getBrokerClient().call<SignalAccount[]>("http.signalAccounts", {}, { signal });
  return serialize(async () => {
    if (signal.aborted || !allowed() || generation(uid) !== start || extensionEnrollment(uid, "signal") !== previous) {
      throw new Error("Signal selection changed.");
    }
    if (accountId) {
      const account = accounts.find(a => a.id === accountId);
      if (!account) throw new Error("Signal account missing.");
      select(account);
    }
    return accounts;
  });
}
