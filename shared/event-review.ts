// What the broker's own card says about a calendar change. The broker works out these facts from the request it will send, and
// the window puts them in words. The controller never writes any of them.
import type { EventTimes } from "./event-time.ts";

export type EventLine =
  | { name: "event" | "newTitle" | "place" | "oldPlace" | "newPlace" | "notes" | "newNotes" | "calendar" | "guests" | "update" | "cancellation" | "reply" | "adds" | "removes"; text: string }
  | { name: "when" | "oldTime" | "newTime"; times: EventTimes; /** It is the first one of a series. */ first?: true }
  /** How many people may hear about it. That is all a Mac says. */
  | { name: "update" | "cancellation"; count: number };

export type EventAction = "create" | "invite" | "edit" | "editOne" | "editAll" | "delete" | "deleteOne" | "deleteAll";

/** One event, or one of a series. "Adds" and "removes" hold what has no line of its own, the way the calendar file has it. */
export interface ReviewedEvent {
  does: EventAction;
  lines: EventLine[];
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
