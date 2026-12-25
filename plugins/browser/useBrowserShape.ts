import { useLayoutEffect } from "react";
import { useMedia } from "@/lib/useMedia";

/** The whole view, a strip above the page with a small live picture, or only a button. */
export type BrowserShape = "full" | "strip" | "pill";

interface Shown {
  /** What the person chose. Without a choice, the window's width decides. */
  minimized: boolean | undefined;
  ownsView: boolean;
  takeover: boolean;
  /** What the chat needs from the person now. */
  waits: string | undefined;
  forget: () => void;
}

/** On a narrow window the browser would cover the chat, so the chat stays and the browser is a strip until it is opened. */
export function useBrowserShape({ minimized, ownsView, takeover, waits, forget }: Shown): { shape: BrowserShape; narrow: boolean } {
  const narrow = useMedia("(width < 80rem)");
  // A question in the chat brings the chat back, except while the person uses the page themselves.
  const asked = narrow && !takeover ? waits : undefined;
  useLayoutEffect(() => { if (asked) forget(); }, [asked, forget]);
  const open = ownsView && (minimized === undefined ? !narrow : !minimized);
  return { narrow, shape: open ? "full" : narrow ? "strip" : "pill" };
}
