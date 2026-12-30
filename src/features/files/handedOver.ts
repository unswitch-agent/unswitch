// The one part of a handover that the message box needs. It loads with the first screen, and handed.ts only when files arrive.
import { useEffect } from "react";
import { useLocation } from "react-router";
import type { Attachment } from "@shared/types";
import { useApp } from "@/lib/store";

/** The draft of a new chat outside a project. */
export const NEW = "new";

/** The new message that the files were meant for takes them. Another message box on the way there leaves them alone. */
export function useHandedOver(draftKey: string, attach: (files: Attachment[]) => void, choose: (how: "start") => void): void {
  const state: unknown = useLocation().state;
  const place = draftKey === NEW && typeof state === "object" && state && "handed" in state ? state.handed : undefined;
  const waiting = useApp(s => s.handedOver);
  const mine = waiting && waiting.id === place ? waiting : undefined;
  useEffect(() => {
    if (!mine) return;
    // Strict mode mounts twice. Only what is still waiting after that is taken.
    const taking = setTimeout(() => {
      useApp.getState().set({ handedOver: null });
      attach(mine.attachments);
      if (mine.choose) choose("start");
    });
    return () => clearTimeout(taking);
  }, [mine, attach, choose]);
}
