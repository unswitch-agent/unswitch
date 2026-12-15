// @crafter/uber-cli 0.1.0, git 5b7bbb076daaa734a987b901e4f97728a790a957.
// Send verified bytes over a private pipe, never execute an arbitrary PATH entry.
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";
import { BRAND } from "../../shared/brand.ts";
import { asRecord, isRecord } from "../../shared/record.ts";
import { uberCommand, UberCliError, type UberOperation } from "../connectors/uber-operations.ts";
import { spawnWrapped, wrapEgressWorkerCommand } from "../security/process-sandbox.ts";
import { APP_VERSION } from "../version.ts";
import { attachJsonLineReader, encodeJsonLine } from "../workers/framing.mjs";
import { uberBundle } from "./uber-profile.ts";

const worker = fileURLToPath(new URL("./uber-worker.mjs", import.meta.url));
const sha256 = "ea296a89de2d9818b8982a1431eca430ba05a1c0e1cc7b0cefd5d55a8526a82a";
const rider = "https://riders.uber.com/graphql";
const rides = "https://m.uber.com/go/graphql";
const pricing = ["CurrentUserRidersWeb", "SavedPlaces", "GetStatus", "PudoLocationSearch", "PudoResolveLocationPudoFragment", "Products"];
const permitted: Record<UberOperation, string[]> = {
  me: ["CurrentUserRidersWeb"],
  estimate: pricing, preview: pricing, status: ["GetStatus"], cancelPreview: ["GetStatus"],
  book: ["TripRequest"], cancel: ["TripCancel"],
};

interface Invocation {
  bundle: string;
  dataDir: string;
  profile: string;
  session: string;
  key: string;
  op: UberOperation;
  args: unknown;
  pending?: unknown;
  signal: AbortSignal;
  send: typeof fetch;
}
interface Result { envelope: unknown; pending?: unknown; session: string }

function verifiedBundle(file: string) {
  try {
    const info = statSync(file);
    if (info.isFile() && info.size === 796924) {
      const bundle = readFileSync(file);
      if (createHash("sha256").update(bundle).digest("hex") === sha256) return bundle;
    }
  } catch {
    // Missing and mismatched installations both require the pinned release.
  }
  throw new UberCliError("unavailable");
}

/** Validate installation without acquiring credentials or contacting Uber. */
export function verifyUberRuntime(): void {
  verifiedBundle(uberBundle());
}

export async function runUberCli(input: Invocation): Promise<Result> {
  const { dataDir, op, profile, session, key, pending } = input;
  const args = uberCommand(profile, op, input.args);
  const bundle = verifiedBundle(input.bundle).toString("base64");
  const lifetime = new AbortController();
  const signal = AbortSignal.any([input.signal, lifetime.signal, AbortSignal.timeout(90_000)]);
  signal.throwIfAborted();
  const child = spawnWrapped(wrapEgressWorkerCommand(worker, { dataDir }), { cwd: "/", stdio: ["pipe", "pipe", "ignore"] });
  let frames = 0;
  let verifiedRider: string | undefined;
  let complete: Result | undefined;
  const write = op === "book" || op === "cancel";
  async function relay(frame: Record<string, unknown>) {
    if (++frames > (write ? 1 : op === "me" ? 2 : 16) || frame.id !== frames || typeof frame.body !== "string" ||
        typeof frame.cookie !== "string" || frame.cookie.length > 64 * 1024) throw new UberCliError("blocked");
    const body = asRecord(JSON.parse(frame.body));
    const name = body?.operationName;
    // The CLI requests an optional trip count alongside the rider. It uses
    // null when unavailable. Enrollment only needs the verified identity.
    if (op === "me" && name === "RiderCompletedTripsCount" && frame.url === rides) {
      child.stdin?.write(encodeJsonLine({
        id: frame.id, status: 200, body: JSON.stringify({ data: { riderCompletedTripsCount: null } }), cookies: [],
      }));
      return;
    }
    const url = name === "CurrentUserRidersWeb" ? rider : rides;
    if (frame.url !== url || typeof name !== "string" || !permitted[op].includes(name)) throw new UberCliError("blocked");
    // Uber can grant rider and booking access separately. Never send a
    // rider-only credential to the booking host, or treat a ride read denial
    // as a failed account enrollment. Writes retain their uncertain outcome.
    const rideRead = !write && url === rides;
    if (!frame.cookie) throw new UberCliError(rideRead ? "ride-access" : "blocked");
    if (write) {
      const payload = asRecord(asRecord(pending)?.payload);
      const expected = op === "book" ? payload?.variables : { current: true, uuid: payload?.tripUuid };
      if (!payload || !expected || !isDeepStrictEqual(body?.variables, expected)) throw new UberCliError("blocked");
    }
    const origin = new URL(url).origin;
    const response = await input.send(url, {
      method: "POST", redirect: "manual", signal, body: frame.body,
      headers: { accept: "application/json", "content-type": "application/json", origin, referer: origin + "/",
        "user-agent": `${BRAND.id}-Agent/${APP_VERSION} (Uber ride assistant)`, "x-csrf-token": "x", cookie: frame.cookie },
    });
    if (response.status === 401 || response.status === 403 || (url === rider && response.status === 404)) {
      throw new UberCliError(rideRead ? "ride-access" : "auth");
    }
    if (response.status !== 200 || response.redirected) throw new UberCliError("network");
    const text = await response.text();
    const json = asRecord(JSON.parse(text));
    // Surface an expired login without allowing the CLI's browser refresh or retry.
    if (Array.isArray(json?.errors) && json.errors.some(error => {
      const code = asRecord(asRecord(error)?.extensions)?.code;
      return code === "unauthenticated" || code === "unauthorized";
    })) throw new UberCliError(rideRead ? "ride-access" : "auth");
    if (!json?.data || (json.errors != null && (!Array.isArray(json.errors) || json.errors.length))) throw new UberCliError("failed");
    if (op === "me") {
      const uuid = asRecord(asRecord(json.data)?.currentUser)?.uuid;
      if (typeof uuid !== "string" || !uuid.trim()) throw new UberCliError("failed");
      verifiedRider = uuid;
    }
    // The CLI treats any truthy cancellation value as success. Demand the
    // exact mutation acknowledgements before reporting a completed write.
    if (op === "cancel" && asRecord(json.data)?.tripCancel !== true) throw new UberCliError("failed");
    if (op === "book") {
      const trip = asRecord(asRecord(json.data)?.tripRequest);
      if (!trip || typeof trip.uuid !== "string" || !trip.uuid || trip.errorCode || trip.errorKey) throw new UberCliError("failed");
    }
    child.stdin?.write(encodeJsonLine({ id: frame.id, status: response.status, body: text, cookies: response.headers.getSetCookie() }));
  }

  return new Promise<Result>((resolve, reject) => {
    const fail = (error?: unknown) => {
      signal.removeEventListener("abort", fail);
      lifetime.abort();
      child.kill("SIGKILL");
      reject(error instanceof UberCliError ? error : new UberCliError("failed"));
    };
    signal.addEventListener("abort", fail, { once: true });
    child.once("error", fail);
    child.once("close", code => {
      signal.removeEventListener("abort", fail);
      if (code !== 0 || !complete) return fail();
      const envelope = asRecord(complete.envelope);
      if (envelope?.ok === true && ((write && !frames) ||
          (op === "me" && (!verifiedRider || asRecord(envelope.result)?.uuid !== verifiedRider)))) return fail();
      lifetime.abort();
      resolve(complete);
    });
    if (!child.stdin || !child.stdout) return fail();
    child.stdin.on("error", fail);
    child.stdout.on("error", fail);
    attachJsonLineReader(child.stdout, line => {
      try {
        const frame: unknown = JSON.parse(line);
        if (complete || !isRecord(frame)) return fail();
        if ("id" in frame) void relay(frame).catch(fail);
        else if ("envelope" in frame && typeof frame.session === "string") {
          complete = { envelope: frame.envelope, session: frame.session, pending: frame.pending };
        } else fail();
      } catch (error) { fail(error); }
    }, { maxFrameBytes: 4 * 1024 * 1024, onOverflow: fail });
    child.stdin.write(encodeJsonLine({ bundle, profile, args, key, session, pending }));
  });
}
