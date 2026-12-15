import assert from "node:assert/strict";
import { createCipheriv, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { sealUberSession } from "../server/broker/uber-login.ts";
import { uberBundle } from "../server/broker/uber-profile.ts";
import { runUberCli, verifyUberRuntime } from "../server/broker/uber-worker.ts";
import { parseUberReply, uberPending, type UberOperation } from "../server/connectors/uber-operations.ts";
import { uberFixture } from "./helpers/uber.ts";

// Exercise the production package. All provider traffic is simulated.
const bundle = uberBundle();

it("checks the app's packaged Uber runtime without a global CLI or rider account", () => {
  assert.equal(bundle, join(import.meta.dirname, "../node_modules/@crafter/uber-cli/dist/main.js"));
  verifyUberRuntime();
});

function syntheticSession() {
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const input = {
    version: 1, savedAt: new Date().toISOString(),
    cookies: [{ name: "fixture", value: "synthetic", domain: ".uber.com", path: "/", expires: -1, secure: true }],
  };
  const data = Buffer.concat([cipher.update(JSON.stringify(input)), cipher.final()]);
  return {
    key: key.toString("hex"),
    session: JSON.stringify({ v: 1, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") }),
  };
}

it("refuses even same-size replacements for the pinned CLI before launch", async t => {
  const dataDir = mkdtempSync(join(tmpdir(), "unswitch-uber-digest-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const replacement = join(dataDir, "main.js");
  writeFileSync(replacement, Buffer.alloc(796924));
  await assert.rejects(runUberCli({
    bundle: replacement, dataDir, profile: "unswitch", ...syntheticSession(), signal: t.signal,
    op: "status", args: {}, send: async () => assert.fail("No network request before bundle verification"),
  }), { code: "unavailable" });
});

const confinedHost = { skip: process.platform === "win32" ? "Requires OS process sandbox (macOS Seatbelt or Linux bwrap)" : false };

it("verifies the rider without contacting the optional trip-count service", confinedHost, async t => {
  const dataDir = mkdtempSync(join(tmpdir(), "unswitch-uber-enroll-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const profile = "unswitch";
  const cookie = { name: "fixture", value: "synthetic", domain: "riders.uber.com", path: "/", expires: -1,
    secure: true, httpOnly: true, sameSite: "Lax" as const };
  const login = sealUberSession([cookie]);
  const user = { uuid: "fixture_rider", firstName: "Alex", lastName: "Example" };
  const run = async (response: Response, session = login) => {
    const requests: string[] = [];
    const result = await runUberCli({
      bundle, dataDir, profile, ...session, signal: t.signal, op: "me", args: {},
      send: async (url, init) => {
        requests.push(JSON.parse(String(init?.body)).operationName);
        assert.equal(String(url), "https://riders.uber.com/graphql");
        assert.equal(new Headers(init?.headers).get("cookie"), "fixture=synthetic");
        return response;
      },
    });
    assert.deepEqual(requests, ["CurrentUserRidersWeb"]);
    return parseUberReply(profile, "me", result.envelope);
  };
  const data = { currentUser: user };
  assert.deepEqual(await run(Response.json({ data })), { uuid: user.uuid, name: "Alex Example" });
  for (const [response, code] of [
    [Response.json({ data }, { status: 403 }), "auth"],
    [Response.json({ errors: [{ extensions: { code: "unauthenticated" } }] }), "auth"],
    [Response.json({ data, errors: [{ message: "incomplete" }] }), "failed"],
    [Response.json({ data: { currentUser: null } }), "failed"],
    [Response.json({ data: { currentUser: { ...user, uuid: "" } } }), "failed"],
    [Response.json({ data }, { status: 503 }), "network"],
  ] as const) {
    await assert.rejects(run(response), { code });
  }
  // A host-only rider session verifies normally. It must not be sent
  // to another Uber site just because this user wants to see their ride.
  let sent = false;
  await assert.rejects(runUberCli({
    bundle, dataDir, profile, ...login, signal: t.signal, op: "status", args: {},
    send: async () => { sent = true; return Response.json({}); },
  }), { code: "ride-access" });
  assert.equal(sent, false);
  const noRider = sealUberSession([{ ...cookie, domain: "m.uber.com" }]);
  await assert.rejects(run(Response.json({ data }), noRider), { code: "blocked" });
});

it("runs the pinned CLI in isolation from account verification through approved ride and cancellation", confinedHost, async t => {
  const dataDir = mkdtempSync(join(tmpdir(), "unswitch-uber-cli-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const { profile, args, me, pending, status } = uberFixture();
  const variables = pending.payload.variables;
  // SavedPlaces and address search return references. The CLI must resolve
  // coordinates separately before requesting products for the two places.
  const { coordinate: _origin, ...pickup } = variables.origin.location;
  const { coordinate: _destination, ...dropoff } = variables.destinations[0];
  const calls: string[] = [];
  const writes: unknown[] = [];
  const responses: Record<string, unknown> = {
    CurrentUserRidersWeb: {
      currentUser: {
        uuid: me.uuid, firstName: "Alex", lastName: "Example", profiles: me.profiles,
        paymentProfiles: [{ uuid: "payment_fixture", displayable: { displayName: "Example payment" }, tokenType: "fixture" }],
      },
    },
    SavedPlaces: { savedPlaces: [{ ...pickup, savedPlacesMeta: { label: args.from } }] },
    PudoLocationSearch: { pudoLocationSearch: [dropoff] },
    Products: {
      products: { tiers: [{ products: [{
        productUuid: "product_fixture", displayName: "UberX", description: "Fixture car", currencyCode: "USD",
        id: "42", is3p: false, etaInMin: 4, fares: [{ fareAmountE5: 2_110_000, fare: "$21.10", capacity: 4, meta: variables.meta }],
      }] }] },
    },
    TripRequest: { tripRequest: { uuid: status.trip.uuid } },
    GetStatus: { status: { clientStatus: "accepted", trip: { clientStatus: "accepted", uuid: status.trip.uuid, cancelable: true } } },
    TripCancel: { tripCancel: true },
  };
  const send: typeof fetch = async (url, init) => {
    assert.equal(init?.method, "POST");
    assert.equal(init?.redirect, "manual");
    const headers = new Headers(init?.headers);
    assert.match(headers.get("user-agent") ?? "", /-Agent\//);
    assert.equal(headers.get("cookie"), "fixture=synthetic");
    const { operationName, variables: body } = JSON.parse(String(init?.body));
    assert.equal(String(url), operationName === "CurrentUserRidersWeb"
      ? "https://riders.uber.com/graphql" : "https://m.uber.com/go/graphql");
    calls.push(operationName);
    if (operationName === "PudoResolveLocationPudoFragment") {
      assert.ok(body.id === pickup.id || body.id === dropoff.id);
      return Response.json({ data: { pudoResolveLocation: body.id === pickup.id ? variables.origin.location : variables.destinations[0] } });
    }
    assert.ok(Object.hasOwn(responses, operationName));
    if (operationName === "TripRequest" || operationName === "TripCancel") writes.push(body);
    return Response.json({ data: responses[operationName] });
  };
  const cookie = { name: "fixture", value: "synthetic", domain: ".uber.com", path: "/", expires: -1,
    secure: true, httpOnly: true, sameSite: "Lax" as const };
  const login = sealUberSession([cookie,
    { ...cookie, name: "other-site", domain: ".example.test" },
    { ...cookie, name: "wrong-domain", domain: "auth.uber.com" },
    { ...cookie, name: "expired", expires: 1 },
    { ...cookie, name: "partitioned", partitionKey: "https://example.test" },
  ]);
  const runner = { bundle, dataDir, profile, ...login, signal: AbortSignal.timeout(60_000), send };
  async function invoke<K extends UberOperation>(op: K, args: unknown = {}, pending?: unknown) {
    const output = await runUberCli({ ...runner, op, args, pending });
    return { result: parseUberReply(profile, op, output.envelope), pending: output.pending };
  }
  assert.equal((await invoke("me")).result.uuid, me.uuid);
  assert.deepEqual(calls, ["CurrentUserRidersWeb"]);
  const fares = await invoke("estimate", { from: args.from, to: args.to });
  assert.equal(fares.result.options[0]?.amount, 21.1);
  const preview = await invoke("preview", { ...args, maxFare: 25 });
  assert.ok(uberPending(profile, preview.result, preview.pending) > Date.now());
  assert.equal(writes.length, 0);
  const booked = await invoke("book", { confirm: preview.result.confirmToken }, preview.pending);
  assert.equal(booked.result.tripUuid, status.trip.uuid);
  assert.deepEqual(writes, [variables]);
  assert.equal((await invoke("status")).result.trip?.uuid, booked.result.tripUuid);
  const removal = await invoke("cancelPreview");
  assert.ok(uberPending(profile, removal.result, removal.pending) > Date.now());
  assert.equal(writes.length, 1);
  const cancelled = await invoke("cancel", { confirm: removal.result.confirmToken }, removal.pending);
  assert.equal(cancelled.result.tripUuid, booked.result.tripUuid);
  assert.deepEqual(writes, [variables, { current: true, uuid: booked.result.tripUuid }]);
  assert.equal(calls.filter(name => name === "Products").length, 2);
  assert.equal(calls.filter(name => name === "PudoResolveLocationPudoFragment").length, 4);
});

it("blocks automatic re-quotes, redirects, challenges and partial provider replies", confinedHost, async t => {
  const dataDir = mkdtempSync(join(tmpdir(), "unswitch-uber-block-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const { profile, pending, cancelPending } = uberFixture();
  const runner = { bundle, dataDir, profile, ...syntheticSession(), signal: AbortSignal.timeout(60_000) };
  let mutations = 0;
  for (const [op, record, data] of [
    ["cancel", cancelPending, { tripCancel: "false" }],
    ["book", pending, { tripRequest: { uuid: "trip_fixture", errorKey: "ambiguous" } }],
  ] as const) {
    await assert.rejects(runUberCli({
      ...runner, op, pending: record, args: { confirm: record.token },
      send: async () => { mutations++; return Response.json({ data }); },
    }), { code: "failed" });
  }
  assert.equal(mutations, 2, "ambiguous write acknowledgements must not be accepted or retried");
  let sends = 0;
  pending.payload.quoteExpiresAt = new Date(Date.now() - 1000).toISOString();
  await assert.rejects(runUberCli({
    ...runner, pending, op: "book", args: { confirm: pending.token },
    send: async () => { sends++; return Response.json({}); },
  }), { code: "blocked" });
  assert.equal(sends, 0, "fetching a fresh quote after approval is outside the scope of a booking");

  const data = { status: { clientStatus: "idle", trip: null } };
  for (const [response, code] of [
    [Response.redirect("https://example.test/other"), "network"],
    [Response.json({ data }, { status: 206 }), "network"],
    [Response.json({ data }, { status: 403 }), "ride-access"],
    [Response.json({ errors: [{ extensions: { code: "unauthenticated" } }] }), "ride-access"],
    [Response.json({ data, errors: [{ message: "private_fixture" }] }), "failed"],
  ] as const) {
    await assert.rejects(runUberCli({
      ...runner, op: "status", args: {}, send: async () => { sends++; return response; },
    }), { code });
  }
  assert.equal(sends, 5, "failed requests must not be automatically retried");
});
