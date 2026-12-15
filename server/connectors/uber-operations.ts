// Pinned @crafter/uber-cli 0.1.0 JSON contract. The runtime and broker both
// validate inputs. Only the broker can exchange a preview token for a write.
import { z } from "zod";
import { isRecord } from "../../shared/record.ts";
import { isUberProfile, type UberSignInError } from "../../shared/uber.ts";

type Failure = UberSignInError | "ride-access" | "unsupported" | "invalid" | "not-found" | "blocked" | "network" | "failed" | "unavailable";
export class UberCliError extends Error {
  readonly code: Failure;
  constructor(code: Failure) {
    super(`Uber: ${code}`);
    this.code = code;
  }
}

export function uberProfile(raw: unknown): string {
  if (!isUberProfile(raw)) throw new UberCliError("invalid");
  return raw;
}

const commands = {
  me: "me", estimate: "rides estimate", status: "rides status",
  preview: "rides request", book: "rides request",
  cancelPreview: "rides cancel", cancel: "rides cancel",
} as const;
export type UberOperation = keyof typeof commands;

const requestToken = z.string().regex(/^rq_[a-z0-9]{12}$/);
const cancelToken = z.string().regex(/^rc_[a-z0-9]{12}$/);
const controls = /[\p{Cc}\u2028\u2029\u202A-\u202E\u2066-\u2069]/u;
const input = (max: number) => z.string().max(max).trim().min(1).refine(s => !s.startsWith("--") && !controls.test(s));
const route = {
  from: input(400).describe("Pickup address, coordinates or saved Uber place such as home."),
  to: input(400).describe("Destination address, coordinates or saved Uber place."),
  payment: input(120).describe("Payment method name. Defaults to the last selected method or the first available.").optional(),
};
const empty = z.strictObject({});
const argumentsByOp = {
  me: empty, status: empty, cancelPreview: empty,
  estimate: z.strictObject(route),
  preview: z.strictObject({
    ...route,
    product: input(120).describe("Exact ride name or ID from the fare options."),
    maxFare: z.number().positive().describe("Maximum estimate in the quoted currency. The final fare may change.").optional(),
  }),
  book: z.strictObject({ confirm: requestToken }),
  cancel: z.strictObject({ confirm: cancelToken }),
} satisfies Record<UberOperation, z.ZodType>;
type UberArgs = { [K in UberOperation]: z.infer<typeof argumentsByOp[K]> };

function parameters(op: "estimate" | "preview" | "status" | "cancelPreview") {
  const { $schema: _schema, ...schema } = z.toJSONSchema(argumentsByOp[op], { target: "draft-7", io: "input" });
  return schema;
}

export const uberParameters = {
  estimate: parameters("estimate"), preview: parameters("preview"),
  status: parameters("status"), cancelPreview: parameters("cancelPreview"),
};

export function uberArgs<K extends UberOperation>(op: K, raw: unknown): UberArgs[K] {
  if (typeof op !== "string" || !Object.hasOwn(commands, op) || !isRecord(raw) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(raw)) || Object.values(raw).includes(undefined)) {
    throw new UberCliError("invalid");
  }
  const parsed = argumentsByOp[op].safeParse(raw);
  if (!parsed.success) throw new UberCliError("invalid");
  return parsed.data as UberArgs[K];
}

export function uberCommand(profile: string, op: UberOperation, raw: unknown): string[] {
  const args = uberArgs(op, raw);
  // Only emit the strict schema's keys. Inline values prevent addresses from
  // being parsed as additional CLI switches, even when they contain "=".
  const flags = Object.entries(args).map(([key, value]) => `--${key === "maxFare" ? "max-fare" : key}=${value}`);
  return [...commands[op].split(" "), "--json", "--map=off", `--profile=${uberProfile(profile)}`, ...flags];
}

// Project the fields used in reviews and replies. Never forward raw account
// records, CLI suggestions, route traces, driver photos, PINs or provider errors.
const display = (max: number) => z.string().max(max).refine(s => !controls.test(s) && !/(?:rq|rc)_[a-z0-9]{12}/i.test(s));
const label = (max: number) => display(max).trim().min(1);
const id = display(128).regex(/^[A-Za-z0-9_-]+$/);
const instant = z.iso.datetime();
const place = z.object({
  name: label(400), address: display(500),
  latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180),
});
const amount = z.number().nonnegative();
const option = z.object({
  id, name: label(120), fare: label(80), amount: amount.nullable(), currency: z.string().regex(/^[A-Z]{3}$/),
  pickupInMinutes: z.number().nonnegative().nullable(), arrivesAt: instant.nullable(), seats: z.int().positive(),
});
const trip = z.object({
  uuid: id, status: label(100), headline: display(300).nullable(), fare: display(80).nullable(),
  pickupEta: display(100).nullable(), arrivalEta: instant.nullable(), cancelable: z.boolean(),
  driver: z.object({ name: label(120) }).nullable(),
  vehicle: z.object({ description: display(180), plate: display(40).nullable() }).nullable(),
  stops: z.array(z.object({ title: display(400) })).max(20),
});
const itinerary = { pickup: place, dropoff: place, payment: label(120) };
const results = {
  me: z.object({ uuid: id, name: label(160) }),
  estimate: z.object({ ...itinerary, options: z.array(option).min(1).max(100), quotedAt: instant }),
  status: z.object({ state: label(100), trip: trip.nullable() }),
  preview: z.object({
    ...itinerary, status: z.literal("preview"), confirmToken: requestToken, expiresAt: instant, ride: option.extend({ amount }),
  }),
  cancelPreview: z.object({
    status: z.literal("preview"), confirmToken: cancelToken, expiresAt: instant, trip: trip.extend({ cancelable: z.literal(true) }),
  }),
  book: z.object({
    status: z.literal("requested"), tripUuid: id, ride: label(120), fare: label(80), requoted: z.boolean(),
  }),
  cancel: z.object({ status: z.literal("cancelled"), tripUuid: id, cancelled: z.literal(true) }),
} satisfies Record<UberOperation, z.ZodType>;
export type UberReply = { [K in UberOperation]: z.infer<typeof results[K]> };

function failure(code: unknown): Failure {
  switch (code) {
    case "auth.missing": case "auth.expired": case "auth.challenge": return "auth";
    case "blocked.confirm": case "blocked.max-fare": case "blocked.killswitch": return "blocked";
    case "usage": return "invalid";
    case "not-found": case "network": return code;
    default: return "failed";
  }
}

export function parseUberReply<K extends UberOperation>(profile: string, op: K, raw: unknown): UberReply[K] {
  if (typeof op !== "string" || !Object.hasOwn(commands, op) || !isRecord(raw) || raw.version !== "1" ||
      raw.profile !== uberProfile(profile) || raw.command !== commands[op] || !instant.safeParse(raw.timestamp).success) {
    throw new UberCliError("failed");
  }
  if (raw.ok === false && isRecord(raw.error) && !("result" in raw)) throw new UberCliError(failure(raw.error.code));
  if (raw.ok !== true || "error" in raw || "errors" in raw || !isRecord(raw.result) ||
      "error" in raw.result || "errors" in raw.result || raw.result.partial) throw new UberCliError("failed");
  const parsed = results[op].safeParse(raw.result);
  if (!parsed.success) throw new UberCliError("failed");
  return parsed.data as UberReply[K];
}

// v0.1.0 stores the actual order separately from its JSON preview. Validate
// what the CLI will submit, including its single destination and payment.
const location = z.strictObject({
  addressLine1: place.shape.name, addressLine2: place.shape.address,
  coordinate: z.strictObject({ latitude: place.shape.latitude, longitude: place.shape.longitude }),
  id: z.string(), provider: z.string(), source: z.string(),
});
const booking = z.object({
  productId: id, productName: option.shape.name, paymentUuid: id,
  approvedAmount: amount, approvedFare: option.shape.fare, quoteExpiresAt: instant,
  variables: z.strictObject({
    type: z.literal("ON_DEMAND"), capacity: option.shape.seats, locationSource: z.literal("SEARCH"),
    meta: z.string().min(1), origin: z.strictObject({ location }), destinations: z.tuple([location]),
    payment: z.strictObject({
      paymentMethodDisplayName: itinerary.payment, paymentProfileUUID: id, profileTokenType: z.string(),
      profileType: z.string().regex(/^personal$/i), profileUUID: id, useCredits: z.literal(false),
    }),
    vehicleView: z.strictObject({ description: z.string(), id: z.int(), is3p: z.boolean() }),
  }),
});

function matches(place: UberReply["preview"]["pickup"], target: z.infer<typeof location>) {
  return place.name === target.addressLine1 && place.address === target.addressLine2 &&
    place.latitude === target.coordinate.latitude && place.longitude === target.coordinate.longitude;
}

export function uberPending(profile: string, preview: UberReply["preview" | "cancelPreview"], raw: unknown): number {
  const expires = Date.parse(preview.expiresAt);
  if (!isRecord(raw) || raw.profile !== uberProfile(profile) || raw.token !== preview.confirmToken ||
      raw.expiresAt !== preview.expiresAt || !Number.isFinite(expires)) throw new UberCliError("blocked");

  if ("trip" in preview) {
    if (raw.action !== "rides.cancel" || !isRecord(raw.payload) || raw.payload.tripUuid !== preview.trip.uuid) {
      throw new UberCliError("blocked");
    }
    return expires;
  }

  const parsed = booking.safeParse(raw.payload);
  if (raw.action !== "rides.request" || !parsed.success) throw new UberCliError("blocked");
  const { productId, productName, approvedAmount, approvedFare, paymentUuid, quoteExpiresAt, variables } = parsed.data;
  const { ride, payment, pickup, dropoff } = preview;
  if (ride.id !== productId || ride.name !== productName || ride.amount !== approvedAmount ||
      ride.fare !== approvedFare || ride.seats !== variables.capacity ||
      payment !== variables.payment.paymentMethodDisplayName || paymentUuid !== variables.payment.paymentProfileUUID ||
      !matches(pickup, variables.origin.location) || !matches(dropoff, variables.destinations[0])) {
    throw new UberCliError("blocked");
  }
  // Stop before the CLI's 15s auto-requote window. A fresh route or price
  // needs a new preview and a new human confirmation.
  return Math.min(expires, Date.parse(quoteExpiresAt) - 30_000);
}
