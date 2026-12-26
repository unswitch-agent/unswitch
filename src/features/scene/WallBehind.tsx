import "./surfaces.css";
import { useLayoutEffect, useRef } from "react";
import { useT } from "@/lib/i18n";
import type { SceneTheme } from "./looks";
import { forgetLight, theLight } from "./light";
import { reportScene } from "./sceneContext";
import { Wall } from "./Wall";

/** The wall behind whatever page is open. Its parent is told which theme it shows, and the page's surfaces get their light from that. */
export function WallBehind({ theme }: { theme: SceneTheme }) {
  const t = useT();
  const behind = useRef<HTMLDivElement>(null);
  const words = useRef(t);
  useLayoutEffect(() => { words.current = t; });
  useLayoutEffect(() => {
    const at = behind.current, view = at?.parentElement;
    if (!at || !view) return;
    const made = Wall.behind(view, at, theme);
    if (!made) { reportScene(words.current("start.themeOff")); return; }
    view.dataset.wall = theme;
    const lost = (event: Event) => { event.preventDefault(); forgetLight(); reportScene(words.current("start.themeStopped")); };
    const canvas = theLight()?.canvas;
    canvas?.addEventListener("webglcontextlost", lost);
    return () => { canvas?.removeEventListener("webglcontextlost", lost); delete view.dataset.wall; made.dispose(); };
  }, [theme]);
  return <div className="scene" ref={behind} aria-hidden />;
}
