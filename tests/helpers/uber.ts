import type { EnrollUberSession } from "../../server/broker/uber-login.ts";
import assert from "node:assert/strict";
import type { runUberCli } from "../../server/broker/uber-worker.ts";
import type { UberOperation } from "../../server/connectors/uber-operations.ts";

// Independent synthetic wire examples for @crafter/uber-cli 0.1.0. Include
// fields the CLI really emits but Unswitch should never send to the model.
export function uberFixture(now = Date.now()) {
  const profile = "unswitch";
  const at = (offset: number) => new Date(now + offset).toISOString();
  const args = { from: "home", to: "Example Station", product: "UberX" };
  const me = {
    uuid: "rider_fixture", name: "Alex Example", email: "private@example.test", phone: null, rating: null,
    country: "US", uberOne: false, completedTrips: 2,
    paymentMethods: [{ uuid: "payment_fixture", name: "Example payment", selected: true, type: "fixture" }],
    profiles: [{ uuid: "profile_fixture", name: "Personal", type: "Personal", defaultPaymentMethod: "payment_fixture" }],
  };
  const pickup = { name: "Example House", address: "1 Example Road", latitude: 1.25, longitude: -2.5, matchedBy: "saved" };
  const dropoff = {
    name: "Example Station", address: "5 Example Road", latitude: 1.28, longitude: -2.52, matchedBy: "search",
    alternatives: [{ id: "private_alt", name: "Example Heights", address: "9 Example Road" }],
  };
  const ride = {
    id: "product_fixture", name: "UberX", description: "Fixture car", tier: null, seats: 4, fare: "$21.10", amount: 21.1,
    currency: "USD", pickupInMinutes: 4, arrivesAt: at(780_000), badges: [],
  };
  const route = { pickup, dropoff, payment: "Example payment" };
  const estimate = {
    ...route, options: [ride], quotedAt: at(0),
    nearbyVehicles: [{ latitude: 1.26, longitude: -2.49, etaMinutes: 3 }],
  };
  const preview = {
    ...route, status: "preview", ride, confirmToken: "rq_fixture00001", expiresAt: at(600_000), notice: "private_notice",
  };
  const location = (where: typeof pickup) => ({
    addressLine1: where.name, addressLine2: where.address,
    coordinate: { latitude: where.latitude, longitude: where.longitude }, id: where === pickup ? "origin_fixture" : "destination_fixture", provider: "google_places", source: "SEARCH",
  });
  const pending = {
    profile, token: preview.confirmToken, action: "rides.request", createdAt: at(0), expiresAt: at(600_000),
    summary: { from: pickup.name, to: dropoff.name, payment: route.payment, ride: ride.name, fare: ride.fare },
    payload: {
      from: args.from, to: args.to, productId: ride.id, productName: ride.name, paymentUuid: "payment_fixture",
      approvedAmount: 21.1, approvedFare: ride.fare, quoteExpiresAt: at(180_000),
      variables: {
        capacity: 4, destinations: [location(dropoff)], locationSource: "SEARCH", type: "ON_DEMAND",
        meta: JSON.stringify({ upfrontFare: { signature: { expiresAt: (now + 180_000) / 1000 } } }),
        origin: { location: location(pickup) },
        payment: {
          paymentMethodDisplayName: route.payment, paymentProfileUUID: "payment_fixture", profileTokenType: "fixture",
          profileType: "Personal", profileUUID: "profile_fixture", useCredits: false,
        },
        vehicleView: { description: ride.description, id: 42, is3p: false },
      },
    },
  };
  const trip = {
    uuid: "trip_fixture", status: "accepted", headline: "Driver assigned", detail: "private_detail", fare: "$21.10",
    pickupEta: "4 min", arrivalEta: at(780_000), cancelable: true, pin: "private_pin",
    driver: { name: "Pat Example", rating: null, photo: "https://example.test/private_photo" },
    vehicle: { description: "Blue car", plate: "EXAMPLE", location: { latitude: 1.26, longitude: -2.49 } },
    stops: [{ title: pickup.name, type: "Pickup", location: location(pickup).coordinate }], route: "private_route",
  };
  const status = { state: "accepted", trip, lastRequest: null };
  const cancelPreview = { status: "preview", confirmToken: "rc_fixture00001", expiresAt: at(120_000), trip, notice: "private_notice" };
  const cancelPending = {
    profile, token: cancelPreview.confirmToken, action: "rides.cancel", createdAt: at(0), expiresAt: at(120_000),
    summary: { driver: trip.driver.name, status: trip.status }, payload: { tripUuid: trip.uuid },
  };
  const book = { status: "requested", tripUuid: trip.uuid, ride: ride.name, fare: ride.fare, requoted: false };
  const cancel = { status: "cancelled", tripUuid: trip.uuid, cancelled: true };
  const envelope = (command: string, result: unknown) => ({
    version: "1", command, profile, timestamp: at(0), ok: true, result,
    nextSteps: [{ command: "uber rides request --confirm rq_fixture00001", reason: "private_hint" }],
  });
  return { args, profile, me, estimate, status, preview, pending, cancelPreview, cancelPending, book, cancel, envelope };
}

const commands = {
  me: "me", estimate: "rides estimate", status: "rides status", preview: "rides request",
  book: "rides request", cancelPreview: "rides cancel", cancel: "rides cancel",
};

export function uberHostFixture() {
  const wire = uberFixture();
  const state = {
    frozen: false, session: "fixture_session_a",
    beforeReply: async (_op: UberOperation) => {},
  };
  const host = {
    session: () => state.session,
    credentials: () => ({ bundle: "fixture_bundle", key: "fixture_key" }),
    frozen: () => state.frozen,
  };
  const calls: UberOperation[] = [];
  const writes: { op: string; args: unknown; pending: unknown }[] = [];
  const invoke: typeof runUberCli = async ({ op, args, pending, profile }) => {
    assert.equal(profile, wire.profile);
    calls.push(op);
    if (op === "book" || op === "cancel") writes.push({ op, args, pending });
    await state.beforeReply(op);
    const record = op === "preview" ? wire.pending : op === "cancelPreview" ? wire.cancelPending : undefined;
    return { envelope: wire.envelope(commands[op], wire[op]), pending: structuredClone(record), session: "fixture_refreshed" };
  };
  const runtime = {
    async prepare() { return "fixture-browser"; },
    async login(_path: string, _signal: AbortSignal, enroll: EnrollUberSession) {
      return enroll({ key: "b".repeat(64), session: "fixture_private_login" });
    },
  };
  return { host, invoke, calls, writes, wire, state, runtime };
}
