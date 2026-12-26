// What each lit theme is made of. The numbers were chosen on real screens, in pixels where nothing else is said.
import type { StartTheme } from "@shared/types";

export type SceneTheme = Exclude<StartTheme, "flat">;

export interface Look {
  /** The shader that lights it. */
  n: 1 | 2 | 3;
  /** How thick a tile is, and how far it stands off the wall. */
  thick: number;
  lift: number;
  /** How far the eye moves with the pointer and with the page. Tiles keep their place on the screen while it moves. */
  eye: number;
  scroll: number;
  /** How far the shapes on the wall move with the page. */
  drift: number;
  /** How quickly a shadow gets softer with distance. */
  soft: number;
  bevel: number;
  /** How strong the shadows of the small parts on a tile are. */
  shade: number;
}

export const LOOKS: Record<SceneTheme, Look> = {
  "flat-3d": { n: 1, thick: 12, lift: 14, eye: 0.24, scroll: 0.16, drift: 0.1, soft: 0.62, bevel: 1.4, shade: 0.1 },
  daylight: { n: 2, thick: 17, lift: 24, eye: 0.18, scroll: 0.06, drift: 0.05, soft: 0.15, bevel: 2.6, shade: 0.26 },
  "after-dark": { n: 3, thick: 14, lift: 20, eye: 0.22, scroll: 0.14, drift: 0.08, soft: 0.5, bevel: 2, shade: 0.3 },
};
