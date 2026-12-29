// What the broker's own card says about a calendar change. The broker works out these facts from the request it will send, and
// the window puts them in words. The controller never writes any of them.
import type { EventTimes } from "./event-time.ts";

export type EventLine =
  | { name: "event" | "newTitle" | "place" | "oldPlace" | "newPlace" | "notes" | "newNotes" | "calendar" | "guests" | "update" | "cancellation" | "reply" | "adds" | "removes" | "also"; text: string }
  | { name: "when" | "oldTime" | "newTime"; times: EventTimes; /** It is the first one of a series. */ first?: true }
  /** How many people may hear about it. That is all a Mac says. */
  | { name: "update" | "cancellation"; count: number };

/** `editAny`: the request does not say whether the event is a series. `other`: not about an event, but part of the same request. */
export type EventAction = "create" | "invite" | "edit" | "editOne" | "editAll" | "editAny" | "delete" | "deleteOne" | "deleteAll" | "other";

/**
 * One event, or one of a series. "Adds" and "removes" hold what has no line of its own, the way the calendar file has it.
 * "Also" is the same for a request that has arguments and no file.
 */
export interface ReviewedEvent {
  does: EventAction;
  lines: EventLine[];
  /** What `other` runs, by the name it has in the request. */
  operation?: string;
  /** Whose account it is, when one request can reach several. */
  account?: string;
  /** The broker had no answer from the calendar to compare with, so the lines only say what the request itself does. */
  unchecked?: true;
}

export interface EventReview {
  /** The enrolled account, as the vault has it. */
  account?: string;
  /** Whose clock the times are on: that of the computer running the broker. */
  clock: string;
  events: ReviewedEvent[];
}
