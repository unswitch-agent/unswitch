import "./surfaces.css";
import "./scene.css";
import { X } from "lucide-react";
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { IconButton } from "@/design/ui";
import { useT } from "@/lib/i18n";
import type { SceneTheme } from "./looks";
import { Room } from "./Room";
import { reportScene } from "./sceneContext";

export interface OpenPage { path: string; label: string; page: ReactNode; onClose: () => void }

/** Start on the wall, and what is above the tabs: a tile in the hand, and a page that a tile opened. */
export function Scene({ theme, onRoom, above, open }: { theme: SceneTheme; onRoom: (room: Room | null) => void; above: HTMLDivElement | null; open: OpenPage | null }) {
  const t = useT();
  const behind = useRef<HTMLDivElement>(null);
  const [ready, setReady] = useState<Room | null>(null);
  const words = useRef(t);
  useLayoutEffect(() => { words.current = t; });
  useLayoutEffect(() => {
    if (!behind.current || !above) return;
    const made = Room.open(behind.current, above, theme);
    if (!made) { reportScene(words.current("start.themeOff")); return; }
    onRoom(made);
    setReady(made);
    return () => { onRoom(null); setReady(null); made.dispose(); };
  }, [theme, onRoom, above]);
  return (
    <>
      <div className="scene" ref={behind} aria-hidden />
      {open && ready && above && createPortal(<Card key={open.path} room={ready} {...open} />, above)}
    </>
  );
}

const FIELDS = "input, textarea, select, [contenteditable=true]";

/** A page on the back of the tile that opened it. Nothing behind it reacts until it is closed. */
function Card({ room, path, label, page, onClose }: OpenPage & { room: Room }) {
  const t = useT();
  const card = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  useLayoutEffect(() => { close.current = onClose; });
  useLayoutEffect(() => {
    const el = card.current;
    if (!el) return;
    room.show(el, path);
    return () => room.hide(el);
  }, [room, path]);
  useEffect(() => {
    const el = card.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    // Only what no menu, dialog or field has used. They are drawn outside the page.
    const key = (event: KeyboardEvent) => {
      const { target } = event;
      if (event.key !== "Escape" || event.defaultPrevented || !(target instanceof HTMLElement) || !(target === document.body || el.contains(target))) return;
      if (!target.matches(FIELDS)) { close.current(); return; }
      target.blur();
      el.focus({ preventScroll: true });
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, []);
  return (
    <>
      <div className="scene-scrim" onClick={() => close.current()} aria-hidden />
      <div className="scene-card" role="dialog" aria-label={label} ref={card} tabIndex={-1}>
        <div className="scene-card-bar"><IconButton label={t("common.close")} onClick={() => close.current()}><X className="size-5" /></IconButton></div>
        <div className="scene-card-page">{page}</div>
      </div>
    </>
  );
}
