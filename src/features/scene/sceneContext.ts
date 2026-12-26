// What the lit themes need from the tabs and from Start. All of it is here, so the themes themselves load only for someone who uses one.
import { createContext, type RefObject, useContext, useSyncExternalStore } from "react";
import { startThemeOf } from "@shared/types";
import { useApp } from "@/lib/store";
import type { SceneTheme } from "./looks";
import type { Room } from "./Room";

export interface Scene {
  room: RefObject<Room | null>;
  /** A page that is a tab slides in, one that isn't opens on the back of its tile, and anything else is a page of its own. */
  opensAs: (pathname: string) => "tab" | "back" | "page";
}

export const SceneContext = createContext<Scene | null>(null);
/** Null in Flat. */
export const useScene = () => useContext(SceneContext);

/** This device could not draw it, or stopped. Flat is used until the app opens again. */
let failed = false;
const plain = window.matchMedia("(prefers-contrast: more), (forced-colors: active)");
const listeners = new Set<() => void>();
const changed = () => { for (const tell of listeners) tell(); };
const watch = (tell: () => void) => {
  listeners.add(tell);
  plain.addEventListener("change", tell);
  return () => { listeners.delete(tell); plain.removeEventListener("change", tell); };
};
/** Goes back to Flat and says why, once. */
export function reportScene(why: string) {
  if (failed) return;
  failed = true;
  useApp.getState().toast(why);
  changed();
}

/** The lit theme to draw. Null for Flat, for someone who asked for more contrast, and on a device that can't draw it. */
export function useSceneTheme(): SceneTheme | null {
  const theme = useApp(s => startThemeOf(s.settings.startTheme));
  const able = useSyncExternalStore(watch, () => !failed && !plain.matches);
  return able && theme !== "flat" ? theme : null;
}
