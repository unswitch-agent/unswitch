import "./surfaces.css";
import { type RefObject, useLayoutEffect, useRef } from "react";
import { useT } from "@/lib/i18n";
import { forgetLight, placeLight, theLight } from "./light";
import { LOOKS, type SceneTheme } from "./looks";
import { windowLight } from "./pictures";
import { reportScene } from "./sceneContext";
import { fallOf, Wall } from "./Wall";

/** The wall behind the whole app. `view` is where the open page is. Everything that stands on the wall gets its light from what this writes on the document. */
export function WallBehind({ theme, view }: { theme: SceneTheme; view: RefObject<HTMLElement | null> }) {
  const t = useT();
  const behind = useRef<HTMLDivElement>(null);
  const words = useRef(t);
  useLayoutEffect(() => { words.current = t; });
  useLayoutEffect(() => {
    const at = behind.current, app = at?.parentElement, page = view.current;
    if (!at || !app || !page) return;
    const light = theLight();
    if (!light) { reportScene(words.current("start.themeOff")); return; }
    const remove = placeLight(light, at), wall = Wall.behind(light, page, theme), look = LOOKS[theme], [x, y] = fallOf(look);
    const { dataset, style } = document.documentElement, set = { "--fall-x": x.toFixed(2), "--fall-y": y.toFixed(2), "--fall-shade": String(look.shade) };
    for (const [name, value] of Object.entries(set)) style.setProperty(name, value);
    // Dialogs and menus are drawn outside the app, so they learn of the light from the document.
    dataset.light = app.dataset.wall = theme;
    let here = true;
    if (theme === "daylight") void windowLight().then(url => { if (here && url) style.setProperty("--window-light", `url(${url})`); });
    const lost = (event: Event) => { event.preventDefault(); forgetLight(); reportScene(words.current("start.themeStopped")); };
    light.canvas.addEventListener("webglcontextlost", lost);
    return () => {
      here = false;
      light.canvas.removeEventListener("webglcontextlost", lost);
      delete dataset.light;
      delete app.dataset.wall;
      for (const name of [...Object.keys(set), "--window-light"]) style.removeProperty(name);
      wall.dispose();
      remove();
    };
  }, [theme, view]);
  return <div className="scene" ref={behind} aria-hidden />;
}
