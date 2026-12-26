// How much of the window voice mode takes. In a conversation it fills the screen, because the talk is what is there. Anywhere
// else it is a bar, so the page stays in view and can be used by voice.
import { useLocation } from "react-router";
import { useApp } from "./store";

const isTalk = (pathname: string) => pathname === "/" || /^\/(?:chat|canvas)\//.test(pathname);

/** Whether voice mode is, or would open as, a bar. The person or a spoken wish can choose the other one. */
export function useVoiceBar(): boolean {
  const { pathname } = useLocation();
  const chosen = useApp(s => s.voiceBar);
  return chosen ?? !isTalk(pathname);
}

/** Voice mode is over the page, which can't be seen or used. */
export function useVoiceCovers(): boolean {
  const open = useApp(s => s.voiceFor !== null), bar = useVoiceBar();
  return open && !bar;
}
