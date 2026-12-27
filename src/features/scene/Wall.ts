// The wall behind every page in the lit themes, and the eye that looks at it. What stands on a page is drawn by the browser (surfaces.css),
// so it scrolls, sticks and takes the keyboard as it always did. Room adds the tiles of Start, which are drawn here with the wall.
import { type Frame, type Light, paintLight, SLAB_NUMBERS } from "./light";
import { LOOKS, type Look, type SceneTheme } from "./looks";
import { clamp, each, mix, move, readColor, type Rgb, type Spring, spring } from "./numbers";
import { MAX } from "./shaders";
import type { Tone } from "./slab";

const TONES: Record<Tone, string> = { accent: "--tile-accent", deep: "--tile-deep", tint: "--tile-tint", paper: "--surface", hot: "--tile-hot" };
export const isTone = (value: string | undefined): value is Tone => value !== undefined && Object.hasOwn(TONES, value);
/** The light never gets sharper than this. The words are drawn by the browser and always are as sharp as the screen. */
const SHARPEST = 2.5;
/** A frame that takes longer than this, in milliseconds, is late. */
const LATE = 21, FRAMES = 24;
/** A page that moves this many pixels in a second is a blur. */
const QUICK = 1400;
/** The shapes follow a page less and less, so a long one never leaves the wall empty. */
const FAR = 3000;

/** The sun of Daylight, on a clear morning. */
const HOUR = 8.6;
export const sun = (() => {
  const t = (HOUR - 7) / 12, up = Math.sin(Math.PI * t), side = Math.cos(Math.PI * t), warm = Math.abs(side) ** 2.2;
  const v: Rgb = [-side * 0.95, -(0.38 + 0.32 * up), 0.82 + 0.3 * up], long = Math.hypot(...v), from = each(v, x => x / long);
  return {
    from, side, up, fall: [-from[0] / from[2], -from[1] / from[2]] as const,
    color: [mix(0.76, 0.86, warm), mix(0.75, 0.7, warm), mix(0.73, 0.55, warm)] as Rgb,
    sky: [mix(0.33, 0.3, warm), mix(0.36, 0.33, warm), 0.42] as Rgb,
  };
})();

/** Where shadows fall, for each pixel of height. */
export const fallOf = ({ n }: Look): readonly [number, number] => n === 2 ? sun.fall : n === 1 ? [0, 0.42] : [0, 0.2];

export interface Paints { tones: Record<Tone, Rgb>; page: Rgb; near: Rgb; far: Rgb; dusk: Rgb; shapes: [Rgb, Rgb, Rgb] }

export class Wall {
  protected readonly look: Look;
  protected readonly calm = window.matchMedia("(prefers-reduced-motion: reduce)");
  protected readonly off = new AbortController();
  private readonly dressing = new MutationObserver(() => { this.paints = null; this.wake(); });
  private readonly turn: ReturnType<typeof paintLight>;
  private paints: Paints | null = null;
  protected W = 0; protected H = 0; protected left = 0; protected top = 0;
  /** The wall goes on beside the page, behind the side menu and side panels. */
  private whole: Frame = [0, 0, 0, 0];
  protected readonly eyeX = spring(0, 90, 17, 0.0004); protected readonly eyeY = spring(0, 90, 17, 0.0004); protected readonly dim = spring(0, 160, 25, 0.003);
  /** How quickly the page moves, from 0 to 1. The edges of the sun get softer on tiles that rush past them, or every tile would flicker. */
  private readonly rush = spring(0, 120, 22, 0.004);
  protected readonly pointer = { x: 0, y: 0, at: -9 };
  private raf = 0; private frameAt = 0; protected clock = 0; protected moved = -9; private scrolled = 0; private wind = 0; private phase = 0;
  /** One pixel of the light covers this many of the screen's, across and down. It is a whole number, so the edge of a tile looks the same wherever it has scrolled to. */
  private grain = 1; private late = 0; private frames = 0;
  /** What scrolls on the page that is open. */
  private scroller: Element | null = null;
  protected readonly numbers = {
    slabs: new Float32Array(MAX * SLAB_NUMBERS), spots: new Float32Array(MAX * 4), depths: new Float32Array(MAX * 4), glows: new Float32Array(MAX * 3),
    shapes: new Float32Array(12), shapeSizes: new Float32Array(12), shapeColors: new Float32Array(9),
  };

  /** `view` is the page, whichever one is open. */
  static behind(light: Light, view: HTMLElement, theme: SceneTheme): Wall {
    const wall = new Wall(light, view, theme, 0);
    wall.watch();
    return wall;
  }

  protected constructor(protected readonly light: Light, protected readonly view: HTMLElement, theme: SceneTheme, order: number) {
    this.look = LOOKS[theme];
    light.prepare(this.look.n);
    this.turn = paintLight(order, () => { this.refresh(); });
  }

  private watch() {
    const { signal } = this.off, passive = { passive: true, signal };
    this.follow();
    // A page brings what it scrolls with, so this listens for any of them.
    this.view.addEventListener("scroll", ({ target }) => {
      if (!(target instanceof HTMLElement) || target.clientHeight < this.H * 0.4 || target.scrollHeight <= target.clientHeight) return;
      this.scroller = target;
      this.wake();
    }, { capture: true, ...passive });
    const size = new ResizeObserver(() => this.refresh());
    size.observe(this.view);
    signal.addEventListener("abort", () => size.disconnect());
    this.refresh();
  }

  /** The eye follows a mouse, and the colors follow the app's. */
  protected follow() {
    const { signal } = this.off;
    this.view.addEventListener("pointermove", event => {
      if (event.pointerType !== "mouse" || !this.W || !this.H) return;
      this.pointer.x = (event.clientX - this.left) / this.W * 2 - 1;
      this.pointer.y = (event.clientY - this.top) / this.H * 2 - 1;
      this.pointer.at = this.clock;
      this.wake();
    }, { passive: true, signal });
    document.addEventListener("visibilitychange", () => this.wake(), { signal });
    this.dressing.observe(document.documentElement, { attributeFilter: ["data-theme", "data-color"] });
  }

  dispose() {
    this.off.abort();
    cancelAnimationFrame(this.raf);
    this.dressing.disconnect();
    this.turn.stop();
  }

  private get fall() { return fallOf(this.look); }
  /** How many pixels the light has for each one of the page. */
  protected get ratio(): number { const screen = window.devicePixelRatio || 1; return screen / Math.max(this.grain, Math.ceil(screen / SHARPEST)); }
  protected get still() { return this.calm.matches; }
  /** Something else paints, or there is nowhere to paint yet. */
  private get hidden() { return !this.turn.first() || !this.light.canvas.isConnected; }

  /** Something has another place or size. It is read and drawn at once, before the browser shows the page with it. */
  protected refresh() {
    if (this.off.signal.aborted) return;
    this.measure();
    if (this.W && this.H && !this.hidden) { this.paint(); this.wake(); }
  }

  /** True when the view has another size. */
  protected measure(): boolean {
    const { left, top, width, height } = this.view.getBoundingClientRect(), turned = this.W !== width || this.H !== height;
    Object.assign(this, { left, top, W: width, H: height });
    const wall = this.hidden ? undefined : this.light.canvas.parentElement?.getBoundingClientRect();
    if (width && height && wall) {
      this.whole = [wall.left - left, wall.top - top, wall.width, wall.height];
      this.light.resize(wall.width, wall.height, this.ratio);
    }
    return turned;
  }

  // ---------- Colors ----------

  protected dress(): Paints {
    if (this.paints) return this.paints;
    const style = getComputedStyle(document.documentElement), read = (name: string) => readColor(style.getPropertyValue(name)), dark = document.documentElement.dataset.theme === "dark";
    const tones = { accent: read(TONES.accent), deep: read(TONES.deep), tint: read(TONES.tint), paper: read(TONES.paper), hot: read(TONES.hot) };
    const page = read("--bg"), { accent, tint } = tones, most = Math.max(...accent), { n } = this.look;
    this.paints = {
      tones, page, dusk: accent,
      near: dark && n === 1 ? each(page, (v, i) => v * 0.8 + accent[i]! * 0.07) : each(page, v => mix(v, 1, 0.8)),
      far: n === 2 ? each(page, v => v * 0.98) : n === 3 ? each(page, v => v * 0.55) : page,
      shapes: n === 1 ? [read("--shape-2"), read("--shape"), read("--shape-2")]
        : n === 2 ? [each(tint, (v, i) => mix(v, page[i]!, 0.3)), each(tint, (v, i) => mix(v, accent[i]!, 0.13)), [0.8, 0.81, 0.82]]
        : [each(accent, v => v * 1.7 + 0.03), [1, 0.115, 0.04], each(accent, v => v * 1.4 + most * 0.12)],
    };
    return this.paints;
  }

  // ---------- Movement. It runs only while something moves. ----------

  protected wake() { if (!this.raf && !document.hidden && !this.off.signal.aborted && !this.hidden) this.raf = requestAnimationFrame(ms => this.frame(ms)); }

  private frame(ms: number) {
    this.raf = 0;
    if (!this.W || !this.H || this.hidden) { this.frameAt = 0; return; }
    const gap = this.frameAt ? ms - this.frameAt : 0;
    this.frameAt = ms;
    const busy = this.step(gap ? clamp(gap / 1000, 0.001, 0.05) : 1 / 60);
    // Another sharpness empties the picture, so it has to change before this frame is painted and never after.
    if (gap) this.pace(gap);
    this.paint();
    if (busy) this.wake(); else this.frameAt = 0;
  }

  /** On a slow device only the light gets less sharp. The words never do. A few late frames, as when a page loads, change nothing. */
  private pace(gap: number) {
    if (gap > 400) return;
    if (gap > LATE) this.late++;
    if (++this.frames < FRAMES) return;
    const slow = this.late > FRAMES / 2, screen = window.devicePixelRatio || 1, next = Math.round(screen / this.ratio) + 1;
    this.late = this.frames = 0;
    if (!slow || screen / next < 1) return;
    this.grain = next;
    this.light.resize(this.whole[2], this.whole[3], this.ratio);
  }

  protected go(s: Spring, dt: number): boolean { return move(s, dt, this.still); }

  /** How far the page in view has scrolled. */
  protected get depth(): number { return this.scroller?.isConnected ? Math.max(0, this.scroller.scrollTop) : 0; }
  /** How much of the light is for reading by, from 0 to 1. Words lie straight on the wall there, so its neon is weaker and its shadows lighter. */
  protected get reading(): number { return 1; }

  /** Moves everything on by `dt` seconds. False once it lies still. `quiet` keeps the eye where it is. */
  protected step(dt: number, quiet = false): boolean {
    const { look, pointer, still, depth } = this;
    this.clock += dt;
    let busy = false;
    const speed = (depth - this.scrolled) / dt;
    if (depth !== this.scrolled) { this.moved = this.clock; this.scrolled = depth; busy = true; } else if (this.clock - this.moved < 0.12) busy = true;
    // The eye moves, and the tiles stay where they are: only their sides, the shadows and the wall behind them shift.
    const fresh = this.clock - pointer.at < 6 && !quiet;
    this.eyeX.to = !still && fresh ? -pointer.x * look.eye : 0;
    this.eyeY.to = still ? 0 : (fresh ? -pointer.y * look.eye * 0.8 : 0) + clamp(speed / 3200, -1, 1) * look.scroll;
    for (const s of [this.eyeX, this.eyeY, this.dim]) if (this.go(s, dt)) busy = true;
    // This moves nothing, so it is as gradual for someone who wants less motion.
    this.rush.to = look.n === 2 ? clamp(Math.abs(speed) / QUICK, 0, 1) : 0;
    if (move(this.rush, dt, false)) busy = true;
    if (look.n === 2 && !still) {
      // The leaves move a little after someone does something, and come to rest.
      const want = this.clock - Math.max(this.moved, pointer.at) < 1.6 ? 1 : 0;
      this.wind += (want - this.wind) * (1 - Math.exp(-dt * (want ? 3 : 1.6)));
      if (this.wind < 0.015 && !want) this.wind = 0;
      this.phase += dt * this.wind;
      if (this.wind) busy = true;
    }
    return busy;
  }

  protected paint() { this.shine(0, 0, [-1e6, 1, 1e6, 1]); }

  /** Draws the wall with `count` slabs before it. The `first` ones are in front of the page, and never fade at its edges. */
  protected shine(count: number, first: number, edges: readonly [number, number, number, number]) {
    const { W, H, look, numbers, whole } = this, [left, top, wide, tallest] = whole, paints = this.dress(), wall = -look.thick - look.lift, k = clamp(Math.min(W / 1440, H / 860), 0.56, 1.25);
    const drift = -FAR * (1 - Math.exp(-this.depth / FAR)) * look.drift, sway = -this.eyeX.x * 44;
    // The legs of the first shape end under the names of the tabs.
    const high = 158 * k - H / 2, low = Math.max(0.02 * H, high + 60), half = look.n === 3 ? [5.5, 5.5, 5.5] : [50 * k, 52 * k, 42 * k], tall = look.n === 1 ? 5 : look.n === 2 ? mix(20, 8, this.reading) : 0;
    for (const [i, [x, y, r, leg]] of ([[-0.4 * W, low, 150 * k, low - high - 24], [0.44 * W, 0.1 * H, 142 * k, 0.34 * H], [0.03 * W, 0.6 * H, 122 * k, 0.3 * H]] as const).entries()) {
      numbers.shapes.set([x + sway * (i + 1) * 0.3, y + drift * (1 + i * 0.5), r, leg], i * 4);
      numbers.shapeSizes.set([half[i]!, wall + tall, 0, 0], i * 4);
    }
    numbers.shapeColors.set(paints.shapes.flat());
    const size = Math.max(wide, tallest * 1.6) * 1.12, x = left + (wide - W) / 2, y = top + (tallest - H) / 2;
    this.light.draw({
      ...numbers, look: look.n, width: W, height: H, whole, count, first, eye: [this.eyeX.x, this.eyeY.x], fall: this.fall, soft: look.soft, wall, time: this.phase, dim: this.dim.x, reading: this.reading, rush: this.rush.x, bevel: look.bevel,
      sun: look.n === 1 ? paints.dusk : sun.color, sky: sun.sky, from: look.n === 2 ? sun.from : [0, -0.3, 0.954], near: paints.near, far: paints.far,
      window: [x - size / 2 + (wide < tallest ? size * 0.12 : 0) - sun.side * wide * 0.1, y - size / 3.2 + sun.up * tallest * 0.05 - tallest * 0.02, size, size / 1.6], edges,
    });
  }
}
