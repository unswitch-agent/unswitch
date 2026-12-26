// The two pictures the light uses. Both are drawn here, so nothing is downloaded.
import { clamp } from "./numbers";

export interface Picture { width: number; height: number; data: Uint8Array }

let drawn: Picture | null = null;
/** What stands between the sun and the wall: a window, and a palm outside it. Red is the window, green the leaves. */
export const windowAndLeaves = (): Picture => drawn ??= drawWindow();

let shown: Promise<string | null> | null = null;
/** The same light, for what the browser draws: a picture to lay over a dialog or a menu. It is almost white where the sun comes in, and a little darker beside it. */
export const windowLight = (): Promise<string | null> => shown ??= new Promise(resolve => {
  const { width, height, data } = windowAndLeaves(), w = width / 2, h = height / 2, canvas = Object.assign(document.createElement("canvas"), { width: w, height: h }), g = canvas.getContext("2d");
  if (!g) { resolve(null); return; }
  const picture = g.createImageData(w, h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const from = (y * 2 * width + x * 2) * 4, sun = data[from]! * data[from + 1]! / 65025, to = (y * w + x) * 4;
    picture.data.set(sun > 0.5 ? [255, 253, 248, (sun - 0.5) * 2 * 150] : [38, 50, 84, (0.5 - sun) * 2 * 30], to);
  }
  g.putImageData(picture, 0, 0);
  canvas.toBlob(blob => resolve(blob && URL.createObjectURL(blob)));
});

function drawWindow(): Picture {
  const w = 1024, h = 640;
  const sheet = (fill: string): [HTMLCanvasElement, CanvasRenderingContext2D] => {
    const canvas = Object.assign(document.createElement("canvas"), { width: w, height: h });
    const g = canvas.getContext("2d", { willReadFrequently: true });
    if (!g) throw new Error("No room to draw the window.");
    g.fillStyle = fill;
    g.fillRect(0, 0, w, h);
    return [canvas, g];
  };
  /** Out of focus: made smaller and larger again. */
  const soften = (canvas: HTMLCanvasElement, g: CanvasRenderingContext2D, steps: readonly number[]) => {
    for (const step of steps) {
      const small = Object.assign(document.createElement("canvas"), { width: Math.round(w / step), height: Math.round(h / step) });
      const s = small.getContext("2d");
      if (!s) return;
      s.imageSmoothingQuality = g.imageSmoothingQuality = "high";
      s.drawImage(canvas, 0, 0, small.width, small.height);
      g.drawImage(small, 0, 0, w, h);
    }
  };
  const [pane, a] = sheet("#000");
  a.setTransform(1, 0.1, -0.16, 1, 64, -34);
  a.fillStyle = "#fff";
  for (const [x, width] of [[40, 270], [336, 270], [632, 330]] as const) for (const [y, height] of [[-60, 268], [234, 330]] as const) a.fillRect(x, y, width, height);
  a.setTransform(1, 0, 0, 1, 0, 0);
  soften(pane, a, [8, 5]);
  const [far, b] = sheet("#fff"), [near, c] = sheet("#fff");
  const frond = (g: CanvasRenderingContext2D, x: number, y: number, long: number, from: number, bend: number, leaf: number) => {
    const parts = 26;
    g.fillStyle = "#000";
    for (let i = 0; i < parts; i++) {
      const t = i / parts, angle = from + bend * t, size = leaf * Math.sin(Math.PI * Math.min(1, t * 0.86 + 0.12)) ** 0.8;
      x += Math.cos(angle) * long / parts;
      y += Math.sin(angle) * long / parts;
      for (const side of [-1, 1]) {
        g.save();
        g.translate(x, y);
        g.rotate(angle + side * (1.12 - t * 0.55));
        g.beginPath();
        g.moveTo(0, -1.5);
        g.quadraticCurveTo(size * 0.45, -size * 0.085, size, size * 0.05);
        g.quadraticCurveTo(size * 0.45, size * 0.085, 0, 1.5);
        g.fill();
        g.restore();
      }
      g.beginPath();
      g.arc(x, y, 2.6 * (1 - t) + 0.8, 0, 7);
      g.fill();
    }
  };
  frond(b, -30, 250, 330, -0.35, 0.75, 105);
  frond(b, 660, -50, 330, 1.95, -0.7, 110);
  frond(b, 1060, 120, 330, 2.7, 0.65, 112);
  frond(b, 330, -70, 250, 0.9, 0.7, 90);
  frond(b, 1040, 470, 260, 3.5, -0.5, 90);
  frond(c, -40, 60, 350, 0.25, 0.6, 120);
  frond(c, 880, -60, 320, 1.35, 0.7, 118);
  frond(c, 60, 700, 300, -1.1, 0.6, 100);
  soften(far, b, [14, 9, 5]);
  soften(near, c, [22, 12, 6]);
  const [glass, leaves, closer] = [a, b, c].map(g => g.getImageData(0, 0, w, h).data) as [Uint8ClampedArray, Uint8ClampedArray, Uint8ClampedArray];
  const data = new Uint8Array(w * h * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = glass[i]!;
    data[i + 1] = 255 * (1 - (1 - leaves[i]! / 255) * 0.82) * (1 - (1 - closer[i]! / 255) * 0.62);
    data[i + 3] = 255;
  }
  return { width: w, height: h, data };
}

/** Plaster: slopes in red and green, light and dark in blue. It repeats without a seam, and it is the same on every device. */
export function plaster(size: number): Picture {
  let seed = 7;
  const next = () => (seed = seed * 16807 % 2147483647) / 2147483647;
  const ease = (t: number) => t * t * (3 - 2 * t);
  const height = new Float32Array(size * size);
  for (const [cells, much] of [[8, 0.5], [24, 0.55], [64, 0.5], [128, 0.55]] as const) {
    const grid = Float32Array.from({ length: cells * cells }, next);
    const at = (x: number, y: number) => grid[y % cells * cells + x % cells]!;
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      const u = x / size * cells, v = y / size * cells, i = Math.floor(u), j = Math.floor(v), s = ease(u - i), t = ease(v - j);
      height[y * size + x]! += much * ((at(i, j) * (1 - s) + at(i + 1, j) * s) * (1 - t) + (at(i, j + 1) * (1 - s) + at(i + 1, j + 1) * s) * t);
    }
  }
  const at = (x: number, y: number) => height[(y + size) % size * size + (x + size) % size]!;
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const i = (y * size + x) * 4;
    data[i] = clamp(128 + (at(x - 1, y) - at(x + 1, y)) * 300, 0, 255);
    data[i + 1] = clamp(128 + (at(x, y - 1) - at(x, y + 1)) * 300, 0, 255);
    data[i + 2] = clamp(at(x, y) / 2.1 * 255, 0, 255);
    data[i + 3] = 255;
  }
  return { width: size, height: size, data };
}
