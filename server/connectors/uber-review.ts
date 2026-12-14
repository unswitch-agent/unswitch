import { translator } from "../../shared/messages.ts";
import type { UberReply } from "./uber-operations.ts";

export interface UberConnection {
  enrollment: string;
  accountId: string;
  profile: string;
  external?: boolean;
  label: string;
}

export interface RideReview {
  id: string;
  action: "book" | "cancel";
  expires: number;
  account: string;
  fields: { label: string; value: string }[];
  details: string;
}

export interface RideResult {
  result: unknown;
  review?: RideReview;
}

type Place = UberReply["preview"]["pickup"];
function where(place: Place) {
  return [place.name, place.address, `(${place.latitude}, ${place.longitude})`].filter(Boolean).join(" · ");
}

/** The signed details and the text/voice card share one projection of the CLI preview. */
export function rideReview(locale: string, preview: UberReply["preview" | "cancelPreview"], account: string,
  id: string, expires: number): RideReview {
  const t = translator(locale);
  const action = "ride" in preview ? "book" : "cancel";
  const fields: RideReview["fields"] = [];
  if ("ride" in preview) {
    const { ride } = preview;
    fields.push(
      { label: t("connector.uber.ride"), value: ride.name },
      { label: t("connector.uber.fare"), value: `${ride.currency} ${ride.amount} (${ride.fare})` },
      { label: t("connector.uber.from"), value: where(preview.pickup) },
      { label: t("connector.uber.to"), value: where(preview.dropoff) },
      { label: t("connector.uber.payment"), value: preview.payment },
    );
    if (ride.pickupInMinutes != null) fields.push({ label: t("connector.uber.pickupTime"), value: t("connector.uber.minutes", { count: ride.pickupInMinutes }) });
    fields.push({ label: t("connector.uber.charge"), value: t("connector.uber.chargeHint") });
  } else {
    const { trip } = preview;
    fields.push({ label: t("connector.uber.ride"), value: trip.headline || trip.status });
    const route = trip.stops.map(stop => stop.title).filter(Boolean).join(" → ");
    if (route) fields.push({ label: t("connector.uber.route"), value: route });
    const vehicle = [trip.driver?.name, trip.vehicle?.description, trip.vehicle?.plate].filter(Boolean).join(" · ");
    if (vehicle) fields.push({ label: t("connector.uber.driver"), value: vehicle });
    fields.push({ label: t("connector.uber.fee"), value: t("connector.uber.feeHint") });
  }
  return { id, action, expires, account, fields, details: JSON.stringify({ action, account, fields }, null, 2) };
}
