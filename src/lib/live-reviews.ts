import type { ChatMessage, LiveDesktopStreamEvent, Part } from "@shared/types";
import { useMemo, useSyncExternalStore } from "react";
import type { DispatchPermission } from "@shared/dispatch-permissions";
import { currentLiveOwner, onLiveOwnerLost } from "./live-owner";

// Keep private cards separate from shared messages. A chat reload only returns receipts.
type Review = Extract<LiveDesktopStreamEvent, { kind: "review" }>;
let held: { chatId: string; sessionId: string } | undefined;
const empty: readonly Review[] = [];
let cards = empty;
// The broker's own question for a delegated task. Everyone else only has a stand-in with the same id.
let asked: { sessionId: string; permission: DispatchPermission } | undefined;
const retired = new Set<string>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function replace(next: readonly Review[]) {
  if (!next.length && !cards.length) return;
  cards = next;
  for (const listener of listeners) listener();
}

function ask(next: typeof asked) {
  if (asked === next) return;
  asked = next;
  for (const listener of listeners) listener();
}

/** The full review behind a stand-in, in the tab that it belongs to. */
export function useLivePermission(id: string | undefined): DispatchPermission | undefined {
  return useSyncExternalStore(subscribe, () => asked && asked.permission.id === id ? asked.permission : undefined, () => undefined);
}

export function clearLiveReviews() {
  held = undefined;
  replace(empty);
}
onLiveOwnerLost(() => {
  retired.clear();
  ask(undefined);
  clearLiveReviews();
});

// Drop the private card in the same turn as Stop, even if the broker never replies.
// Delayed events from this stream must not revive it or restart media.
export function retireLiveSession(sessionId: string) {
  retired.add(sessionId);
  if (asked?.sessionId === sessionId) ask(undefined);
  if (held?.sessionId === sessionId) clearLiveReviews();
}

export function isRetiredLiveSession(sessionId: string) {
  return retired.has(sessionId);
}

export function receiveLiveReview(event: LiveDesktopStreamEvent) {
  if (!currentLiveOwner()) return;
  if (event.kind === "permission") return ask(event);
  if (event.kind === "state") {
    const { chatId, sessionId, approvalPaused, phase } = event.state;
    if (phase === "closed" || phase === "idle") ask(undefined);
    if (!sessionId || !approvalPaused || phase === "closed" || phase === "idle") return clearLiveReviews();
    if (sessionId !== held?.sessionId || chatId !== held.chatId) replace(empty);
    held = { chatId, sessionId };
  } else if (event.kind === "review" && held?.sessionId === event.sessionId &&
      held.chatId === event.chatId && event.card.status === "pending") {
    replace([...cards.filter(other => other.card.id !== event.card.id), event]);
  }
}

export function retireLiveReview(chatId: string, messageId: string, part: Part) {
  if (!cards.length || part.type !== "live-review" || part.status === "pending") return;
  replace(cards.filter(c => c.chatId !== chatId || c.messageId !== messageId || c.card.id !== part.id));
}

function displayParts(message: ChatMessage, reviews: readonly Review[]) {
  if (!reviews.length || !message.liveDelegation) return message.parts;
  return message.parts?.map(part => {
    if (part.type !== "live-review" || part.status !== "pending") return part;
    return reviews.find(c => c.chatId === message.chatId && c.messageId === message.id && c.card.id === part.id)?.card ?? part;
  });
}

export function useReviewParts(message: ChatMessage) {
  const reviews = useSyncExternalStore(subscribe, () => message.liveDelegation ? cards : undefined, () => undefined);
  return reviews ? displayParts(message, reviews) : message.parts;
}

export function reviewMessages(messages: ChatMessage[], reviews = cards) {
  if (!reviews.length) return messages;
  return messages.map(m => m.liveDelegation ? { ...m, parts: displayParts(m, reviews) } : m);
}

export function useReviewMessages(messages: ChatMessage[]) {
  const reviews = useSyncExternalStore(subscribe, () => cards, () => empty);
  return useMemo(() => reviewMessages(messages, reviews), [messages, reviews]);
}
