// One tile as a thing in space: where it is, how it is turned, and where its words go on it.
import { clamp, mix, move, put, type Rgb, type Spring, spring } from "./numbers";
import { EYE } from "./shaders";

export interface Box { x: number; y: number; w: number; h: number }
export type Tone = "accent" | "deep" | "tint" | "paper" | "hot";

/** What a slab is doing: lying on the wall, in the hand, open as a page, or on its way back to its place. */
type Busy = "" | "hand" | "open" | "back";

export class Slab {
  /** Where the page puts it, from the corner of what scrolls. */
  home: Box = { x: 0, y: 0, w: 0, h: 0 };
  readonly x = spring(0); readonly y = spring(0); readonly w = spring(0); readonly h = spring(0);
  readonly z = spring(0, 260, 26);
  readonly turn = spring(0, 58, 11.5, 0.002);
  /** How it leans while it is carried. */
  readonly rx = spring(0, 150, 20, 0.002); readonly ry = spring(0, 150, 20, 0.002);
  /** From its place (0) to the hand or the middle of the page (1). */
  readonly hold = spring(0, 210, 27, 0.002);
  readonly fly = spring(0, 74, 14.5, 0.0012);
  readonly lit = spring(0, 200, 28, 0.004);
  readonly hand = { x: 0, y: 0, w: 0, h: 0, z: 0 };
  readonly matrix = new Float32Array(16);
  busy: Busy = "";
  wait = 0;
  /** A copy of the tile, above everything else, while it is away from its place. */
  copy: HTMLElement | null = null;
  /** The page on its back while it is open. */
  page: HTMLElement | null = null;
  /** Its words change to the other side when the turn is halfway. */
  onEdge: (() => void) | null = null;

  /** `el` is the tile on Start. A page that no tile opened has none. */
  constructor(readonly el: HTMLElement | null, public tone: Tone) {}

  get springs(): Spring[] { return [this.x, this.y, this.w, this.h, this.z, this.turn, this.rx, this.ry, this.hold, this.fly, this.lit]; }

  /** Goes to `box`, or is there at once. */
  settle({ x, y, w, h }: Box, now: boolean) {
    for (const [s, value] of [[this.x, x], [this.y, y], [this.w, w], [this.h, h]] as const) if (now) put(s, value); else s.to = value;
  }

  move(dt: number, still: boolean): boolean {
    let busy = false;
    for (const s of this.springs) if (move(s, dt, still)) busy = true;
    return busy;
  }
}

/** Where a slab is in the view, and how it is turned. */
export interface Pose extends Box {
  z: number; k: number; t: number; ca: number; sx: number; cb: number;
  /** It lies straight, so its words are only moved and stay as sharp as the screen can draw them. */
  flat: boolean;
  back: boolean;
  /** How much of its own color its words bring, so what it passes in front of doesn't show through. */
  solid: number;
}

/** What it takes to place anything: the size of the view, where the eye is, and the screen's own pixels. */
export interface View { W: number; H: number; ex: number; ey: number; snapX: (v: number) => number; snapY: (v: number) => number }

/** A slab that lies straight faces the eye exactly and at its own size, however far it stands off the wall. */
export function pose(s: Slab, thick: number, origin: { x: number; y: number }, { W, H, ex, ey, snapX, snapY }: View): Pose {
  const held = s.hold.x, f = s.fly.x, tilt = Math.abs(Math.sin(s.turn.x));
  let x = s.x.x + origin.x, y = s.y.x + origin.y, w = s.w.x, h = s.h.x;
  if (held) {
    x = mix(x, s.hand.x, held);
    y = mix(y, s.hand.y, held);
    if (s.hand.w) { w = mix(w, s.hand.w, held); h = mix(h, s.hand.h, held); }
  }
  const flat = !f && tilt < 1e-4 && !s.rx.x && !s.ry.x;
  if (flat) { const right = snapX(x + w), low = snapY(y + h); x = snapX(x); y = snapY(y); w = right - x; h = low - y; }
  // A tile that flies in comes from in front of the wall, so it never passes behind one that has landed.
  x += f * W * 0.62;
  const t = thick / 2, z = s.z.x + held * s.hand.z + (flat ? 0 : Math.min(tilt * h * 0.52, 300)) + f * 330, near = EYE / (EYE - z), k = 1 / near;
  const rx = s.rx.x + s.turn.x + f * 0.12, ry = s.ry.x - f * 1.05;
  const ca = flat ? Math.sign(Math.cos(rx)) : Math.cos(rx), sx = flat ? 0 : Math.sin(rx), sb = Math.sin(ry), cb = Math.cos(ry), m = s.matrix;
  m.set([
    cb * k, 0, -sb * k, 0,
    sb * sx * k, ca * k, cb * sx * k, 0,
    sb * ca * k, -sx * k, cb * ca * k, 0,
    (x + w / 2 - W / 2) / near - ex * z, (y + h / 2 - H / 2) / near - ey * z, z - t * k, 1,
  ]);
  const toEye = sb * ca * (-ex * EYE - m[12]!) - sx * (-ey * EYE - m[13]!) + cb * ca * (EYE - m[14]!);
  return { x, y, w, h, z, k, t, ca, sx, cb, flat, back: flat ? ca < 0 : toEye < 0, solid: Math.min(1, flat ? held * 6 : Math.max(held * 6, tilt * 5, f * 8, (Math.abs(s.rx.x) + Math.abs(s.ry.x)) * 40)) };
}

/** The transform that lays a page element of `cw` by `ch` pixels on the side that is seen. `ox` and `oy` are where the element would be without it. */
export function laid({ matrix: m }: Slab, p: Pose, cw: number, ch: number, ox: number, oy: number, { W, H, ex, ey }: View): string {
  const q = p.back ? -1 : 1, t = p.t * q, su = p.w / cw, sv = p.h / ch * q;
  const at = (i: number) => m[i]!;
  const out = (x: number, y: number, z: number, one: number) => { const w = one - z / EYE; return [W / 2 * w + x + ex * z - ox * w, H / 2 * w + y + ey * z - oy * w, 0, w]; };
  const across = out(at(0) * su, at(1) * su, at(2) * su, 0), down = out(at(4) * sv, at(5) * sv, at(6) * sv, 0);
  const [cx = 0, cy = 0, cz = 0] = [0, 1, 2].map(i => at(12 + i) + at(8 + i) * t - at(i) * p.w / 2 - at(4 + i) * q * p.h / 2);
  return `matrix3d(${[...across, ...down, 0, 0, 1, 0, ...out(cx, cy, cz, 1)].map(v => +v.toFixed(7)).join()})`;
}

/** Where the side that is seen looks. */
export function facing({ matrix: m }: Slab, { back, k }: Pose): Rgb {
  const q = (back ? -1 : 1) / k;
  return [m[8]! * q, m[9]! * q, m[10]! * q];
}

export const smooth = (from: number, to: number, v: number) => { const t = clamp((v - from) / (to - from), 0, 1); return t * t * (3 - 2 * t); };
