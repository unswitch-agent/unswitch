// Broker-backed settings & encrypted vault client for the Garmin Connect plugin.
// The Personal API Key, region binding, and 24-hour JWT exchange live exclusively inside the
// outside Vault Broker (`server/broker/provider-proxies.ts`).

import { getBrokerClient } from "../../server/broker/client.ts";
import { healthReadPolicy, revokeHealthAccess, scheduledHealthReadPolicy } from "../../server/connectors/health-consent.ts";
import type { PluginContext } from "../../server/core/plugins.ts";
import { normalizeGarminApiKey } from "./api.ts";
import type { GarminRegion, GarminStatus } from "./types.ts";

let garminCacheGeneration = 0;
let brokerGarminCache: { connected: boolean; region?: GarminRegion; keyHint?: string; tokenExpiresAt?: number } = {
  connected: false,
};

function setBrokerGarminCache(next: typeof brokerGarminCache): void {
  garminCacheGeneration++;
  brokerGarminCache = next;
}

export function clearGarminStatus() {
  setBrokerGarminCache({ connected: false });
}

/** Refreshes non-secret Garmin connection metadata from the outside Vault Broker. */
export async function syncGarminStatusFromBroker(): Promise<void> {
  const gen = garminCacheGeneration;
  let status: { connected: boolean; region?: GarminRegion; keyHint?: string };
  try {
    status = await getBrokerClient()
      .call<{ connected: boolean; region?: GarminRegion; keyHint?: string }>("http.garmin", { action: "status" })
      .catch(() => ({ connected: false as const }));
  } catch {
    status = { connected: false };
  }
  if (gen !== garminCacheGeneration) return;
  brokerGarminCache = {
    connected: status.connected,
    region: status.connected ? status.region : undefined,
    keyHint: status.connected ? status.keyHint : undefined,
    tokenExpiresAt: status.connected ? brokerGarminCache.tokenExpiresAt : undefined,
  };
}

export function currentGarminRegion(ctx: PluginContext): GarminRegion {
  if (brokerGarminCache.connected && brokerGarminCache.region) return brokerGarminCache.region;
  return ctx.getSetting<GarminRegion>("region") === "cn" ? "cn" : "global";
}

export function hasGarminKey(): boolean {
  return brokerGarminCache.connected;
}

export async function garminStatus(ctx: PluginContext): Promise<GarminStatus> {
  await syncGarminStatusFromBroker();
  const region = currentGarminRegion(ctx);
  return {
    connected: brokerGarminCache.connected,
    region,
    keyHint: brokerGarminCache.keyHint,
    tokenExpiresAt: brokerGarminCache.tokenExpiresAt,
    lastCheckedAt: ctx.getSetting<number>("lastCheckedAt"),
    readPolicy: healthReadPolicy(ctx.userId, "garmin"),
    scheduledReadPolicy: scheduledHealthReadPolicy(ctx.userId, "garmin"),
  };
}

export async function saveGarminSettings(
  ctx: PluginContext,
  input: { region?: GarminRegion; key?: string },
): Promise<{ ok: true; status: GarminStatus } | { ok: false; problem: string }> {
  const region: GarminRegion = input.region === "cn" ? "cn" : input.region === "global" ? "global" : currentGarminRegion(ctx);
  const incomingKey = input.key?.trim();

  if (incomingKey) {
    const cleaned = normalizeGarminApiKey(incomingKey);
    if (cleaned.length < 12) {
      return { ok: false, problem: "That key looks too short. Copy the full Personal API Key from Garmin Connect Account Settings." };
    }
    try {
      const res = await getBrokerClient().call<{ ok: true; tokenExpiresAt?: number; keyHint?: string }>("http.garmin", {
        region,
        verifyOnly: true,
        saveIfOk: true,
        forceRefresh: true,
        apiKeyOverride: cleaned,
      });
      setBrokerGarminCache({ connected: true, region, keyHint: res.keyHint, tokenExpiresAt: res.tokenExpiresAt });
      // Revoke existing chat read consent synchronously as soon as the replacement key commits,
      // before any follow-up status IPC round-trip.
      revokeHealthAccess(ctx.userId, "garmin");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not verify Garmin Personal API Key.";
      return {
        ok: false,
        problem: /exceeds the size limit/i.test(msg) ? "Garmin Connect returned a response that was too large to read." : msg,
      };
    }
    ctx.setSetting("region", region);
    ctx.setSetting("lastCheckedAt", Date.now());
    ctx.notifyCatalogChanged();
    return { ok: true, status: await garminStatus(ctx) };
  }

  if (hasGarminKey() && region !== currentGarminRegion(ctx)) {
    return {
      ok: false,
      problem: "Your saved Garmin Personal API Key is bound to another region. Re-enter your Personal API Key to switch regions.",
    };
  }
  ctx.setSetting("region", region);
  return { ok: true, status: await garminStatus(ctx) };
}

export async function testGarminConnection(
  ctx: PluginContext,
): Promise<{ ok: true; status: GarminStatus } | { ok: false; problem: string }> {
  await syncGarminStatusFromBroker();
  const region = currentGarminRegion(ctx);
  if (!brokerGarminCache.connected) {
    return { ok: false, problem: "No Garmin Personal API Key is saved yet." };
  }
  try {
    const res = await getBrokerClient().call<{ ok: true; tokenExpiresAt?: number; keyHint?: string }>("http.garmin", {
      region,
      verifyOnly: true,
      forceRefresh: true,
    });
    setBrokerGarminCache({
      connected: true,
      region,
      keyHint: res.keyHint ?? brokerGarminCache.keyHint,
      tokenExpiresAt: res.tokenExpiresAt,
    });
    ctx.setSetting("lastCheckedAt", Date.now());
    return { ok: true, status: await garminStatus(ctx) };
  } catch (err) {
    return { ok: false, problem: err instanceof Error ? err.message : "Could not verify Garmin connection." };
  }
}

export async function removeGarminKey(ctx: PluginContext): Promise<GarminStatus> {
  setBrokerGarminCache({ connected: false });
  await getBrokerClient().call("http.garmin", { action: "disconnect" });
  setBrokerGarminCache({ connected: false });
  ctx.setSetting("lastCheckedAt", undefined);
  ctx.notifyCatalogChanged();
  return garminStatus(ctx);
}
