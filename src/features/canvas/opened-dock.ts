// How the ordinary chat reaches a dock the assistant opened.
import type { ChatMessage } from "@shared/types";
import { useEffect, useRef } from "react";
import { useNavigate } from "react-router";
import { ownPath } from "@shared/pins";
import { api } from "@/lib/api";
import { askedHere } from "@/lib/dock-link";
import { useApp } from "@/lib/store";

export const openedDocks = ({ parts }: ChatMessage): string[] =>
  [...new Set((parts ?? []).flatMap(part => part.type === "activity" && part.status === "done" && part.dockId ? [part.dockId] : []))];

/**
 * Goes to a dock the assistant just made for this conversation. That only happens in the window that asked, and
 * never while the person is typing or has the page in the background. Otherwise the reply has an Open dock link.
 */
export function useOpenedDock(chatId: string, messages: readonly ChatMessage[], loaded: boolean, docked: boolean): void {
  const navigate = useNavigate();
  const seen = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!loaded) return;
    const known = seen.current ??= new Set(messages.flatMap(message => message.status === "streaming" ? [] : openedDocks(message)));
    const fresh = messages.flatMap(openedDocks).filter(id => !known.has(id));
    for (const id of fresh) known.add(id);
    const id = fresh.at(-1);
    const free = () => askedHere.has(chatId) && document.visibilityState === "visible" && !useApp.getState().drafts[chatId]?.trim() && ownPath(window.location.pathname) === `/chat/${chatId}`;
    if (!id || docked || !free()) return;
    void api.readDock(id).then(dock => { if (dock.chatId === chatId && free()) void navigate(`/canvas/${id}`); }, () => undefined);
  }, [chatId, docked, loaded, messages, navigate]);
}
