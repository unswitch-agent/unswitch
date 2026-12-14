import assert from "node:assert/strict";
import { it } from "node:test";
import {
  parseUberReply, uberArgs, UberCliError, uberCommand, uberParameters, uberPending, uberProfile,
} from "../server/connectors/uber-operations.ts";
import { uberFixture } from "./helpers/uber.ts";

const now = Date.UTC(2026, 0, 1);
const { profile, envelope, args, estimate, preview, pending, status, cancelPreview, cancelPending, me, book, cancel } = uberFixture(now);
const error = (code: UberCliError["code"]) => (err: unknown) =>
  err instanceof UberCliError && err.code === code && !JSON.stringify(err).includes("private");

it("maps only validated model inputs to inline uber-cli flags and reserves confirmations for the broker", () => {
  assert.equal(uberProfile("rider_1.test-a"), "rider_1.test-a");
  for (const invalid of ["../x", "", "one/two", "-p", "--help", "x".repeat(65), "a b", 3, {}, null]) {
    assert.throws(() => uberProfile(invalid), error("invalid"));
  }
  const hostile = "1 Example Rd = --confirm=rq_fixture00001";
  assert.deepEqual(uberCommand(profile, "preview", { ...args, from: hostile, maxFare: 25, payment: "Example" }), [
    "rides", "request", "--json", "--map=off", "--profile=unswitch",
    "--from=" + hostile, "--to=Example Station", "--payment=Example", "--product=UberX", "--max-fare=25",
  ]);
  assert.deepEqual(uberCommand(profile, "estimate", { from: " -1.23,2.45 ", to: "work" }).slice(-2), ["--from=-1.23,2.45", "--to=work"]);
  assert.deepEqual(uberCommand(profile, "status", {}), ["rides", "status", "--json", "--map=off", "--profile=unswitch"]);
  assert.equal(uberCommand(profile, "book", { confirm: preview.confirmToken }).at(-1), "--confirm=rq_fixture00001");
  assert.equal(uberCommand(profile, "cancel", { confirm: cancelPreview.confirmToken }).at(-1), "--confirm=rc_fixture00001");
  assert.doesNotMatch(JSON.stringify(uberParameters), /confirm|--profile/i);
  for (const invalid of [
    {}, null, [], { from: "here", to: "there" }, { ...args, from: "\t " }, { ...args, to: "x\ny" },
    { ...args, product: "--help" }, { ...args, profile: "default" }, { ...args, payment: undefined },
    { ...args, to: "x".repeat(401) }, { ...args, from: "X\0Y" }, { ...args, __proto__: { test: true } },
    { ...args, confirm: preview.confirmToken }, { ...args, maxFare: 0 }, { ...args, maxFare: "100" },
    { ...args, maxFare: Infinity }, { ...args, maxFare: NaN },
  ]) assert.throws(() => uberArgs("preview", invalid), error("invalid"));
  for (const op of ["me", "cancelPreview", "status"] as const) {
    assert.throws(() => uberArgs(op, { confirm: preview.confirmToken }), error("invalid"));
    assert.throws(() => uberArgs(op, JSON.parse('{"__proto__":{}}')), error("invalid"));
  }
  assert.throws(() => uberArgs("cancel", { confirm: preview.confirmToken }), error("invalid"));
  assert.throws(() => uberArgs("book", { confirm: cancelPreview.confirmToken }), error("invalid"));
  assert.throws(() => uberArgs("book", { confirm: preview.confirmToken, ...args }), error("invalid"));
});

it("projects CLI results without raw account fields, unneeded location data, PINs or next-step commands", () => {
  const rider = parseUberReply(profile, "me", envelope("me", me));
  const fares = parseUberReply(profile, "estimate", envelope("rides estimate", estimate));
  const active = parseUberReply(profile, "status", envelope("rides status", status));
  assert.deepEqual(rider, { name: "Alex Example", uuid: "rider_fixture" });
  assert.equal(fares.options[0]?.currency, "USD");
  assert.equal(fares.options[0]?.amount, 21.1);
  assert.equal(active.trip?.vehicle?.plate, "EXAMPLE");
  assert.equal(active.trip?.driver?.name, "Pat Example");
  assert.doesNotMatch(JSON.stringify({ rider, fares, active }), /private|nextSteps|nearbyVehicles|rq_fixture|paymentMethods|location/);
  assert.deepEqual(parseUberReply(profile, "status", envelope("rides status", { state: "idle", trip: null, lastRequest: null })),
    { state: "idle", trip: null });
  assert.deepEqual(parseUberReply(profile, "book", envelope("rides request", book)), book);
  assert.deepEqual(parseUberReply(profile, "cancel", envelope("rides cancel", cancel)), cancel);
});

it("fails closed on mismatched, partial, stale-format and unconfirmed CLI results", () => {
  const response = envelope("rides request", preview);
  for (const bad of [
    null, {}, { ...response, version: 1 }, { ...response, version: "2" }, { ...response, profile: "other" },
    { ...response, command: "rides cancel" }, { ...response, error: { message: "private" } }, { ...response, ok: false },
    ...[
      book, { ...preview, partial: true }, { ...preview, errors: [{}] }, { ...preview, confirmToken: cancelPreview.confirmToken },
      { ...preview, expiresAt: "tomorrow" }, { ...preview, ride: { ...preview.ride, amount: null } },
      { ...preview, ride: { ...preview.ride, id: preview.confirmToken } },
      { ...preview, pickup: { ...preview.pickup, latitude: 91 } }, { ...preview, payment: "private\nData" },
      { ...preview, payment: "private rq_fixture00001" }, { ...preview, payment: "\u202EPRIVATE" },
    ].map(result => envelope("rides request", result)),
  ]) assert.throws(() => parseUberReply(profile, "preview", bad), error("failed"));
  assert.throws(() => parseUberReply(profile, "book", response), error("failed"));
  assert.throws(() => parseUberReply(profile, "book", envelope("rides request", { ...book, tripUuid: "" })), error("failed"));
  assert.throws(() => parseUberReply(profile, "cancel", envelope("rides cancel", { ...cancel, cancelled: false })), error("failed"));
  assert.throws(() => parseUberReply(profile, "cancelPreview", envelope("rides cancel", {
    ...cancelPreview, trip: { ...cancelPreview.trip, cancelable: false },
  })), error("failed"));
});

it("returns only local error codes, including when the CLI suggests a replacement confirmation", () => {
  for (const [wire, local] of [
    ["auth.missing", "auth"], ["auth.expired", "auth"], ["auth.challenge", "auth"], ["blocked.killswitch", "blocked"],
    ["blocked.confirm", "blocked"], ["blocked.max-fare", "blocked"], ["network", "network"], ["not-found", "not-found"],
    ["upstream", "failed"], ["private", "failed"],
  ] as const) {
    const failure = {
      version: "1", command: "rides request", timestamp: new Date(now).toISOString(), ok: false, profile,
      error: { code: wire, message: "private", hint: "--confirm rq_fixture00001", retryable: false },
    };
    assert.throws(() => parseUberReply(profile, "book", failure), error(local));
  }
});

it("binds the saved order to the exact route, payment and quote, stopping ahead of automatic re-quotation", () => {
  const reviewed = parseUberReply(profile, "preview", envelope("rides request", preview));
  assert.equal(uberPending(profile, reviewed, pending), now + 150_000);
  const { payload } = pending;
  const { variables } = payload;
  const { payment, destinations } = variables;
  for (const bad of [
    null, { ...pending, token: cancelPending.token }, { ...pending, action: "rides.cancel" }, { ...pending, profile: "other" },
    { ...pending, expiresAt: "invalid" },
    ...[
      { approvedAmount: 22 }, { approvedFare: "$22" }, { productId: "other" }, { productName: "Other" },
      { quoteExpiresAt: "invalid" }, { paymentUuid: "other" },
      ...[
        { capacity: 2 }, { destinations: [...destinations, ...destinations] }, { destinations: [variables.origin.location] },
        { origin: { location: { ...variables.origin.location, coordinate: { latitude: 0, longitude: 0 } } } },
        { tippingSpec: {} }, { payment: { ...payment, paymentMethodDisplayName: "Other" } },
        { payment: { ...payment, profileType: "Business" } },
      ].map(change => ({ variables: { ...variables, ...change } })),
    ].map(change => ({ ...pending, payload: { ...payload, ...change } })),
  ]) assert.throws(() => uberPending(profile, reviewed, bad), error("blocked"));
  const cancellation = parseUberReply(profile, "cancelPreview", envelope("rides cancel", cancelPreview));
  assert.equal(uberPending(profile, cancellation, cancelPending), now + 120_000);
  assert.throws(() => uberPending(profile, cancellation, { ...cancelPending, payload: { tripUuid: "other" } }), error("blocked"));
});
