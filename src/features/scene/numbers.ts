// Small sums the lit themes share.

export const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));
export const mix = (from: number, to: number, share: number) => from + (to - from) * share;

export interface Spring { x: number; to: number; v: number; k: number; d: number; rest: number }

export const spring = (x: number, k = 190, d = 25, rest = 0.02): Spring => ({ x, to: x, v: 0, k, d, rest });
export const put = (s: Spring, value: number) => { s.x = s.to = value; s.v = 0; };

/** Moves a spring on by `dt` seconds. False once it lies still. */
export function move(s: Spring, dt: number, still: boolean): boolean {
  if (s.x === s.to && !s.v) return false;
  if (still) { put(s, s.to); return true; }
  const steps = Math.max(1, Math.ceil(dt / 0.006)), h = dt / steps;
  for (let i = 0; i < steps; i++) { s.v += ((s.to - s.x) * s.k - s.v * s.d) * h; s.x += s.v * h; }
  if (Math.abs(s.to - s.x) < s.rest && Math.abs(s.v) < s.rest * 12) put(s, s.to);
  return true;
}

/** A color as light, which adds up the way real light does. */
export type Rgb = [number, number, number];

const toLight = (v: number) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
export const toScreen = (v: number) => v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055;
export const each = (color: Rgb, change: (value: number, index: number) => number): Rgb => [change(color[0], 0), change(color[1], 1), change(color[2], 2)];

/** Reads the colors in src/design, which are written as #rgb or #rrggbb. */
export function readColor(text: string): Rgb {
  const short = text.trim().replace("#", ""), full = short.length === 3 ? [...short].map(c => c + c).join("") : short;
  const at = (i: number) => toLight((Number.parseInt(full.slice(i, i + 2), 16) || 0) / 255);
  return [at(0), at(2), at(4)];
}
