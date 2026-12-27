// Start in the lit themes: its tiles stand on the wall that is behind every page. The app's own tiles, links and pages stay what they are.
// This puts them in one picture with the slabs and shadows that Light draws, and moves everything in the same frame, so words never slide off their tile.
import { ownPath } from "@shared/pins";
import { type Light, SLAB_NUMBERS, theLight } from "./light";
import type { SceneTheme } from "./looks";
import { clamp, each, mix, put, type Rgb, spring, toScreen } from "./numbers";
import { MAX } from "./shaders";
import { type Box, facing, laid, type Pose, pose, Slab, smooth, type View } from "./slab";
import { isTone, sun, Wall } from "./Wall";

/** How far tiles fade under the names and above the message box. */
const FADE_TOP = 22, FADE_FOOT = 30;
const TURN = "uc-turn";

/** Everything on Start that scrolls as one. */
interface StartParts { page: HTMLElement; scroll: HTMLElement; hold: HTMLElement; view: HTMLElement; held: HTMLElement; length: HTMLElement; foot: HTMLElement | null }

export class Room extends Wall {
  private readonly slabs = new Map<HTMLElement, Slab>();
  private readonly known = new WeakSet<Element>();
  private readonly pages = new MutationObserver(() => this.adopt());
  private readonly tiles = new MutationObserver(changes => {
    // What a tile says changes often and moves nothing. Only a tile that comes, goes or changes size does.
    if (changes.some(({ type, target }) => type === "attributes" || target instanceof Element && target.matches(".uc-wall, .start, .start-waiting, .start-waiting ul"))) this.refresh();
  });
  private readonly sizes = new ResizeObserver(() => this.refresh());
  private start: StartParts | null = null;
  private grid = "";
  private hold: Box = { x: 0, y: 0, w: 0, h: 0 }; private foot = 0; private long = 0;
  private origin = { x: 0, y: 0 };
  private over: Slab | null = null; private down: Slab | null = null;
  private entered = false; private focus: Element | null = null;
  private spotted: Slab | null = null; private open: Slab | null = null;
  /** While it flies, an open page is lit evenly. Once it lies still, the light of the wall falls on it too. */
  private readonly settled = spring(0, 60, 15, 0.004);
  /** What an open page hides, with a hole where the page is. So the page itself needs no background, and the light behind it shows. */
  private readonly under: readonly HTMLElement[]; private hole = "";

  /** Null where the device can't draw it. */
  static open(above: HTMLElement, theme: SceneTheme): Room | null {
    const light = theLight(), view = above.closest<HTMLElement>(".pivot-view"), box = view?.querySelector<HTMLElement>(".pivot-pages");
    return light && view && box ? new Room(light, view, box, above, theme) : null;
  }

  private constructor(light: Light, view: HTMLElement, private readonly box: HTMLElement, private readonly above: HTMLElement, theme: SceneTheme) {
    super(light, view, theme, 1);
    this.under = [...view.querySelectorAll<HTMLElement>(":scope > .pivot-head"), box];
    this.listen();
    this.adopt();
    view.dataset.lit = "";
  }

  override dispose() {
    super.dispose();
    for (const watch of [this.pages, this.tiles, this.sizes]) watch.disconnect();
    for (const [el, slab] of this.slabs) { this.release(slab); Reflect.deleteProperty(el, "animate"); }
    this.slabs.clear();
    this.above.replaceChildren(...[...this.above.children].filter(node => !(node instanceof HTMLElement && node.dataset.copy !== undefined)));
    for (const page of this.box.children) if (page instanceof HTMLElement) page.style.transform = page.style.visibility = "";
    for (const part of this.under) part.style.clipPath = "";
    delete this.view.dataset.lit;
  }

  // ---------- What is on the page ----------

  private listen() {
    const { signal } = this.off, passive = { passive: true, signal };
    this.follow();
    this.box.addEventListener("scroll", () => this.wake(), passive);
    this.view.addEventListener("pointermove", event => { if (event.pointerType === "mouse") this.over = this.slabAt(event.target); }, passive);
    this.view.addEventListener("pointerleave", () => { this.over = null; this.wake(); }, passive);
    this.view.addEventListener("pointerdown", event => { this.down = event.button ? null : this.slabAt(event.target); this.wake(); }, passive);
    for (const name of ["pointerup", "pointercancel"] as const) window.addEventListener(name, () => { if (this.down) { this.down = null; this.wake(); } }, passive);
    // Another page scrolls by itself, and only the wall behind it follows.
    this.box.addEventListener("scroll", ({ target }) => { if (target instanceof Element && target.matches(".page-scroll")) this.wake(); }, { capture: true, ...passive });
    // Where the keyboard is has to be in view. The browser looks for it where it would be without the room.
    this.box.addEventListener("focusin", event => { if (event.target instanceof Element && event.target.matches(":focus-visible")) { this.focus = event.target; this.wake(); } }, { signal });
    this.pages.observe(this.box, { childList: true });
    this.sizes.observe(this.view);
  }

  private slabAt(target: EventTarget | null): Slab | null {
    const el = target instanceof Element ? target.closest<HTMLElement>(".uc-tile") : null;
    return el ? this.slabs.get(el) ?? null : null;
  }

  /** A page arrived or left. */
  private adopt() {
    for (const page of this.box.children) if (!this.known.has(page)) { this.known.add(page); this.pages.observe(page, { childList: true }); }
    const page = this.box.querySelector<HTMLElement>(':scope > [data-page="start"]');
    const at = (name: string) => page?.querySelector<HTMLElement>(name) ?? null;
    const scroll = at(".page-scroll"), hold = at(".page-hold"), view = at(".page-view"), held = at(".page-held"), length = at(".page-length"), foot = at(".page-foot");
    const next = page && scroll && hold && view && held && length ? { page, scroll, hold, view, held, length, foot } : null;
    if (next?.held !== this.start?.held) {
      this.tiles.disconnect();
      if (next) {
        next.scroll.addEventListener("scroll", () => this.wake(), { passive: true, signal: this.off.signal });
        next.held.addEventListener(TURN, event => this.turnOver(event), { capture: true, signal: this.off.signal });
        this.tiles.observe(next.held, { subtree: true, childList: true, attributeFilter: ["data-size", "data-tone", "data-tile"] });
        this.sizes.observe(next.held);
        if (next.foot) this.sizes.observe(next.foot);
      }
    }
    this.start = next;
    this.refresh();
  }

  protected override measure(): boolean {
    const turned = super.measure();
    const start = this.start, seen = new Set<HTMLElement>(), had = this.slabs.size > 0;
    if (start) {
      const found = [...start.held.querySelectorAll<HTMLElement>(".uc-wall > .uc-tile, .start-waiting .uc-tile")];
      // Without what moves them, so this reads where the page itself puts them.
      for (const el of found) { if (!this.slabs.has(el)) this.hush(el); el.style.transform = "none"; }
      const from = start.held.getBoundingClientRect(), wall = start.held.querySelector(".uc-wall")?.getBoundingClientRect();
      const grid = `${this.W} ${wall?.width ?? 0}`, now = turned || grid !== this.grid;
      this.grid = grid;
      this.long = from.height;
      this.foot = start.foot?.offsetHeight ?? 0;
      const hold = start.hold.getBoundingClientRect(), page = start.page.getBoundingClientRect();
      this.hold = { x: hold.left - page.left, y: hold.top - this.top, w: hold.width, h: hold.height };
      start.held.style.setProperty("--foot", `${this.foot}px`);
      start.length.style.height = `${Math.max(0, this.long - hold.height)}px`;
      for (const el of found) {
        const { left, top, width, height } = el.getBoundingClientRect(), home = { x: left - from.left, y: top - from.top, w: width, h: height };
        let slab = this.slabs.get(el);
        const fresh = !slab;
        if (!slab) {
          slab = new Slab(el, "accent");
          this.slabs.set(el, slab);
        }
        if (isTone(el.dataset.tone)) slab.tone = el.dataset.tone;
        slab.home = home;
        slab.settle(home, fresh || now);
        // One that was just added comes from the side.
        if (fresh && had && this.entered && !this.calm.matches) { put(slab.fly, 0.45); slab.fly.to = 0; }
        seen.add(el);
      }
    }
    for (const [el, slab] of this.slabs) if (!seen.has(el)) { if (slab !== this.open) this.release(slab); this.slabs.delete(el); }
    if (!this.entered && seen.size && this.W) this.enter();
    if (this.open?.page) this.middle(this.open);
    return turned;
  }

  /** The first tiles come flying in, one after another. */
  private enter() {
    this.entered = true;
    if (this.calm.matches || this.at() > 0.5) return;
    const low = this.H + 40, seen = [...this.slabs.values()].filter(s => s.home.y + this.hold.y < low).sort((a, b) => a.home.x + a.home.y * 1.4 - b.home.x - b.home.y * 1.4);
    for (const [i, slab] of seen.entries()) { slab.wait = 0.05 + i * 0.042; put(slab.fly, 1); slab.fly.to = 0; }
  }

  /**
   * The library slides and turns a tile by itself where it can. Here the slab does both, for as long as the tile is on the wall. A tile that also
   * moved by itself would be measured on its way, and its slab would stay there while its words went on.
   */
  private hush(el: HTMLElement) {
    Object.defineProperty(el, "animate", { value: undefined, configurable: true });
    for (const moving of el.getAnimations()) moving.cancel();
  }

  private release(slab: Slab) {
    slab.copy?.remove();
    slab.copy = null;
    slab.busy = "";
    if (!slab.el) return;
    for (const name of ["transform", "visibility", "background", "opacity", "z-index", "clip-path"]) slab.el.style.removeProperty(name);
  }

  /** The color of a face that is on the move, as the light shows it. `n` is where the face looks. */
  private lit(color: Rgb, n: Rgb, z: number): Rgb {
    const { look } = this, side = 1 - Math.max(n[2], 0);
    if (look.n === 2) {
      const low = mix(1, mix(0.42, 1, clamp((z + look.thick + look.lift) / 46, 0, 1)), side), sky = mix(1, 0.8 - 0.45 * n[1], side) * low;
      const direct = clamp((n[0] * sun.from[0] + n[1] * sun.from[1] + n[2] * sun.from[2]) / sun.from[2], 0, 1.7);
      return each(color, (v, i) => v * (sun.sky[i]! * sky + sun.color[i]! * direct));
    }
    if (look.n === 3) return each(color, (v, i) => mix(v * 0.98, v * 0.34 + this.dress().shapes[0][i]! * 0.06, smooth(0.03, 0.75, side)));
    return each(color, v => mix(v, v * (0.62 - 0.34 * n[1]) + Math.max(-n[1], 0) * 0.1 * (0.2 + v), smooth(0.02, 0.8, side)));
  }

  // ---------- Movement. It runs only while something moves. ----------

  /** How far each page in view has scrolled, by how much of it is in view. */
  protected override get depth(): number {
    const at = this.at();
    let sum = 0, index = 0;
    for (const page of this.box.children) {
      if (!(page instanceof HTMLElement) || page.dataset.page === undefined) continue;
      const near = 1 - Math.abs(index++ - at);
      if (near > 0) sum += near * Math.max(0, page.querySelector(".page-scroll")?.scrollTop ?? 0);
    }
    return sum;
  }
  protected override get reading(): number { return clamp(Math.max(Math.abs(this.away), this.settled.x), 0, 1); }

  protected override step(dt: number): boolean {
    const { look, still } = this, at = this.at(), slides = at !== this.wasAt;
    this.wasAt = at;
    const quiet = slides || !!this.open || !!this.spotted || [...this.slabs.values()].some(s => s.busy === "hand");
    let busy = super.step(dt, quiet);
    if (this.lies(this.open)) this.settled.to = 1; else put(this.settled, 0);
    if (this.go(this.settled, dt)) busy = true;
    for (const slab of this.all()) {
      if (slab.wait > 0) { slab.wait -= dt; busy = true; this.moved = this.clock; continue; }
      const on = slab.busy === "" && !quiet;
      slab.z.to = on && this.down === slab ? -look.lift * 0.55 : on && this.over === slab ? 14 : 0;
      if (slab.busy !== "hand") slab.rx.to = slab.ry.to = 0;
      if (slab.move(dt, still)) busy = true;
      if (slab.onEdge && Math.abs(slab.turn.x) >= Math.PI / 2) { const change = slab.onEdge; slab.onEdge = null; change(); }
      if (slab.busy === "" && slab.turn.x === slab.turn.to && slab.turn.x) put(slab.turn, 0);
      if (slab.busy === "back" && slab.hold.x < 0.004 && !slab.turn.v) this.landed(slab);
    }
    return busy;
  }

  private *all(): Generator<Slab> {
    yield* this.slabs.values();
    if (this.open && !(this.open.el && this.slabs.get(this.open.el) === this.open)) yield this.open;
  }

  /** Which tab is in the middle, with a part when it is between two. */
  private at() { return this.box.scrollLeft / (this.box.clientWidth || 1); }
  private wasAt = 0;
  /** Where Start is: 0 when it is in view, and 1 or more when it is off to the side. */
  private away = 2;

  protected override paint() {
    const { W, H, start, look, view: host } = this;
    if (!W || !H) return;
    const at = this.at(), wide = this.box.clientWidth, scroll = Math.max(0, start?.scroll.scrollTop ?? 0), sharp = this.ratio;
    // Tiles move by whole pixels of the light, which are whole pixels of the screen too, so both their edges and their words stay sharp.
    const snap = (base: number) => (v: number) => Math.round((base + v) * sharp) / sharp - base, snapX = snap(this.left), snapY = snap(this.top);
    const view: View = { W, H, ex: this.eyeX.x, ey: this.eyeY.x, snapX, snapY };
    const { slabs, spots, depths, glows } = this.numbers;
    let count = 0, index = 0;
    this.away = 2;
    const draw = (slab: Slab, p: Pose, color: Rgb, solid: number, lit: number, sheen: number) => {
      const i = count * SLAB_NUMBERS, j = count * 4, { matrix } = slab, hw = p.w / 2, hh = p.h / 2;
      slabs.set(matrix, i);
      slabs.set([hw, hh, p.t, 5, ...color, solid, lit, sheen, 0, 0], i + 16);
      const hx = hw * p.k * Math.abs(p.cb), hy = (hh * Math.abs(p.ca) + p.t * Math.abs(p.sx)) * p.k, dz = (p.t * Math.abs(p.ca) + hh * Math.abs(p.sx)) * p.k;
      spots.set([matrix[12]!, matrix[13]!, hx, hy], j);
      depths.set([matrix[14]! - dz, matrix[14]! + dz, Math.min(5, hy), 0], j);
      const glow = slab.tone === "accent" || slab.tone === "hot" ? 1 : 0.35;
      glows.set(each(color, v => v * glow), count * 3);
      count++;
    };

    const paints = this.dress();
    for (const page of this.box.children) {
      if (!(page instanceof HTMLElement) || page.dataset.page === undefined) continue;
      const away = index++ - at, seen = Math.abs(away) < 0.995, x = snapX(away * wide);
      set(page, "visibility", seen ? "visible" : "hidden");
      set(page, "transform", x ? `translate(${x}px)` : "none");
      if (page === start?.page) { this.away = away; this.origin = { x: x + this.hold.x, y: snapY(this.hold.y - scroll) }; }
    }
    // First what is in the hand or open, which never fades.
    const inView = Math.abs(this.away) < 0.995, rest: [Slab, Pose][] = [];
    if (start) set(start.held, "transform", `translateY(${this.origin.y - this.hold.y}px)`);
    for (const slab of this.all()) {
      if (slab.el && !inView && !slab.busy) continue;
      if (slab.wait > 0) { if (slab.el) set(slab.el, "visibility", "hidden"); continue; }
      const p = pose(slab, look.thick, this.origin, view);
      this.words(slab, p, view);
      if (p.y > H + 60 || p.y + p.h < -60) continue;
      if (slab.copy || slab.page) { if (count < MAX) this.drawAway(slab, p, draw); } else rest.push([slab, p]);
    }
    const first = count;
    this.cut(this.lies(this.open) ? this.open : null);
    for (const [slab, p] of rest) {
      const plain = count >= MAX;
      if (slab.el) slab.el.toggleAttribute("data-plain", plain);
      if (!plain) draw(slab, p, paints.tones[slab.tone], p.solid, slab.lit.x, slab.tone === "paper" || slab.tone === "tint" ? 0.09 : 0.2);
    }

    const low = this.hold.y + this.hold.h - this.foot, fades = start && inView, topFade = Math.min(scroll, FADE_TOP);
    if (start) {
      set(start.view, "maskImage", `linear-gradient(transparent, #000 ${topFade}px, #000 ${this.hold.h - this.foot - FADE_FOOT + 14}px, transparent ${this.hold.h - this.foot + 14}px)`);
      if (this.focus) this.reveal(start);
    }
    this.shine(count, first, fades ? [this.hold.y, Math.max(topFade, 0.01), low + 14, FADE_FOOT] : [-1e6, 1, 1e6, 1]);
    host.toggleAttribute("data-away", !!this.open);
  }

  /** An open page is in its place, and nothing moves it. */
  private lies(slab: Slab | null): slab is Slab { return !!slab?.page && slab.busy === "open" && slab.hold.x === 1 && !slab.hold.v && slab.turn.x === slab.turn.to; }

  private cut(slab: Slab | null) {
    const { x, y, w, h } = slab?.hand ?? { x: 0, y: 0, w: 0, h: 0 }, hole = slab ? `${x} ${y} ${w} ${h}` : "";
    if (slab?.page) set(slab.page, "background", "none");
    if (hole === this.hole) return;
    this.hole = hole;
    for (const part of this.under) {
      const { left, top } = part.getBoundingClientRect();
      set(part, "clipPath", slab ? `path(evenodd, "M-99-99H${this.W + 99}V${this.H + 99}H-99ZM${x - left + this.left} ${y - top + this.top}h${w}v${h}h${-w}Z")` : "");
    }
  }

  /** Puts the words of a slab on it. */
  private words(slab: Slab, p: Pose, view: View) {
    const { el, copy, page, home } = slab, { origin } = this;
    const color = () => `rgb(${this.lit(this.dress().tones[slab.tone], facing(slab, p), p.z).map(v => Math.round(toScreen(clamp(v, 0, 1)) * 255)).join(" ")} / ${+p.solid.toFixed(3)})`;
    if (copy || page) {
      if (el) set(el, "visibility", "hidden");
      if (copy) {
        set(copy, "visibility", p.back ? "hidden" : "visible");
        if (!p.back) {
          set(copy, "background", p.solid ? color() : "none");
          set(copy, "transform", p.flat && Math.abs(p.w - home.w) < 1.5 ? `translate(${p.x}px,${p.y}px)` : laid(slab, p, home.w, home.h, 0, 0, view));
        }
      }
      if (page) {
        // Not hidden, because it has the keyboard from the start.
        set(page, "opacity", p.back ? "" : "0");
        const { w, h } = slab.hand;
        if (p.back) {
          set(page, "transform", p.flat && Math.abs(p.w - w) < 1.5 ? `translate(${p.x}px,${p.y}px)` : laid(slab, p, w, h, 0, 0, view));
          const { page: plain } = this.dress(), shown = this.lit(plain, facing(slab, p), p.z);
          page.style.setProperty("--shade", p.flat ? "0" : clamp(1 - Math.max(...shown.map(toScreen)) / Math.max(...plain.map(toScreen)), 0, 0.8).toFixed(2));
        }
      }
      return;
    }
    if (!el) return;
    set(el, "visibility", "visible");
    set(el, "opacity", slab.fly.x > 0.02 ? clamp(1.35 - slab.fly.x * 1.6, 0, 1).toFixed(3) : "");
    set(el, "zIndex", slab.fly.x ? String(20 + Math.round(slab.fly.x * 20)) : p.flat ? "" : "10");
    set(el, "background", p.solid ? color() : "");
    const nx = origin.x + home.x, ny = origin.y + home.y, dx = p.x - nx, dy = p.y - ny;
    set(el, "transform", p.flat ? Math.abs(dx) + Math.abs(dy) > 0.004 ? `translate(${+dx.toFixed(4)}px,${+dy.toFixed(4)}px)` : "none" : laid(slab, p, home.w, home.h, nx, ny, view));
    // While a tile grows, its words are already as large as it will be.
    const right = home.w - p.w, below = home.h - p.h;
    set(el, "clipPath", p.flat && (right > 1.5 || below > 1.5) ? `inset(0 ${Math.max(0, right)}px ${Math.max(0, below)}px 0)` : "");
  }

  /** A slab that is in the hand or open. Its color becomes the page's as it turns over. */
  private drawAway(slab: Slab, p: Pose, draw: (slab: Slab, p: Pose, color: Rgb, solid: number, lit: number, sheen: number) => void) {
    const { tones, page } = this.dress(), over = slab.page ? clamp(0.5 - Math.cos(slab.turn.x) * 4, 0, 1) : 0;
    draw(slab, p, each(tones[slab.tone], (v, i) => mix(v, page[i]!, over)), p.solid * (1 - (slab === this.open ? this.settled.x : 0)), Math.min(1, slab.hold.x * 6), 0.1);
  }

  /** Scrolls until what has the keyboard is between the names and the message box. */
  private reveal(start: StartParts) {
    const el = this.focus;
    this.focus = null;
    if (!el || !start.held.contains(el)) return;
    const { top, bottom } = el.getBoundingClientRect(), hold = start.hold.getBoundingClientRect(), high = hold.top + 12, low = hold.bottom - this.foot - 24;
    const by = top < high || bottom - top > low - high ? top - high : bottom > low ? bottom - low : 0;
    if (Math.abs(by) > 1) { start.scroll.scrollTop += by; this.wake(); }
  }

  // ---------- Turning over ----------

  /** The library says when a tile turns and what is on its other side. The slab does the turning. */
  private turnOver(event: Event) {
    const box = event.target, slab = this.slabAt(box);
    if (!slab || !(box instanceof Element) || this.passing) return;
    event.stopImmediatePropagation();
    const detail: unknown = event instanceof CustomEvent ? event.detail : undefined;
    const change = () => { this.passing = true; try { box.dispatchEvent(new CustomEvent(TURN, { detail })); } finally { this.passing = false; } };
    if (this.still || slab.busy || slab.turn.x) { change(); return; }
    slab.onEdge = change;
    slab.turn.to = Math.PI;
    this.wake();
  }
  private passing = false;

  // ---------- In the hand ----------

  private copyOf(slab: Slab): HTMLElement | null {
    if (!slab.el) return null;
    const copy = slab.el.cloneNode(true);
    if (!(copy instanceof HTMLElement)) return null;
    for (const node of [copy, ...copy.querySelectorAll("[id]")]) node.removeAttribute("id");
    copy.dataset.copy = "";
    copy.inert = true;
    copy.ariaHidden = "true";
    copy.style.cssText = `width:${slab.home.w}px;height:${slab.home.h}px`;
    this.above.append(copy);
    return copy;
  }

  /** Lifts a tile off the wall. It keeps the place under the finger it was taken at. */
  lift(el: HTMLElement) {
    const slab = this.slabs.get(el);
    if (!slab || this.open) return;
    slab.copy ??= this.copyOf(slab);
    Object.assign(slab.hand, { x: slab.x.x + this.origin.x, y: slab.y.x + this.origin.y, w: 0, h: 0, z: 70 });
    slab.busy = "hand";
    Object.assign(slab.hold, { k: 900, d: 60, to: 1 });
    this.view.dataset.busy = "hand";
    this.wake();
  }

  /** Where the corner of the tile in the hand is, in the window. */
  carry(el: HTMLElement, x: number, y: number, dt: number) {
    const slab = this.slabs.get(el);
    if (slab?.busy !== "hand") return;
    const nx = x - this.left, ny = y - this.top, vx = (nx - slab.hand.x) / dt, vy = (ny - slab.hand.y) / dt;
    slab.hand.x = nx;
    slab.hand.y = ny;
    // It leans into a quick move, and lies straight as soon as it slows down.
    const lean = (v: number) => Math.abs(v) < 220 ? 0 : clamp((v - Math.sign(v) * 220) * 0.00012, -0.12, 0.12);
    slab.ry.to = mix(slab.ry.to, lean(vx), 0.25);
    slab.rx.to = mix(slab.rx.to, lean(-vy), 0.25);
    if (Math.abs(slab.ry.to) < 0.003) slab.ry.to = 0;
    if (Math.abs(slab.rx.to) < 0.003) slab.rx.to = 0;
    this.wake();
  }

  /** The others make room. Places are from the corner of the wall. */
  arrange(places: ReadonlyMap<HTMLElement, Box>) {
    const from = this.start?.held.getBoundingClientRect(), wall = this.start?.held.querySelector(".uc-wall")?.getBoundingClientRect();
    if (!from || !wall) return;
    for (const [el, { x, y, w, h }] of places) this.slabs.get(el)?.settle({ x: x + wall.left - from.left, y: y + wall.top - from.top, w, h }, false);
    this.wake();
  }

  drop(el: HTMLElement) {
    const slab = this.slabs.get(el);
    delete this.view.dataset.busy;
    if (slab?.busy !== "hand") return;
    slab.busy = "back";
    slab.rx.to = slab.ry.to = 0;
    Object.assign(slab.hold, { k: 210, d: 26, to: 0 });
    this.wake();
  }

  /** Back in its place, the tile itself is there again. */
  private landed(slab: Slab) {
    put(slab.hold, 0);
    put(slab.turn, 0);
    slab.page?.remove();
    slab.page = null;
    if (this.open === slab) this.open = null;
    this.release(slab);
  }

  /** The tile whose options are open stands out. */
  spot(el: HTMLElement | null) {
    if (this.spotted) { this.spotted.lit.to = 0; delete this.spotted.el?.dataset.spot; }
    this.spotted = el ? this.slabs.get(el) ?? null : null;
    if (this.spotted) { this.spotted.lit.to = 1; if (el) el.dataset.spot = ""; }
    this.dim.to = this.spotted ? 0.45 : this.open?.busy === "open" ? 1 : 0;
    if (this.spotted) this.view.dataset.busy = "spot"; else if (this.view.dataset.busy === "spot") delete this.view.dataset.busy;
    this.wake();
  }

  // ---------- A tile that opens ----------

  /** The size and place of an open page, in the middle of the view. */
  private middle(slab: Slab) {
    const { W, H } = this, phone = W < 640, w = Math.round(phone ? W - 16 : Math.min(W - 96, 1080)), h = Math.round(phone ? H - 24 : Math.min(H - 56, 860));
    Object.assign(slab.hand, { w, h, x: Math.round((W - w) / 2), y: Math.round((H - h) / 2), z: 210 });
    if (slab.page) Object.assign(slab.page.style, { width: `${w}px`, height: `${h}px` });
  }

  /** A tile leaves the wall for the middle of the page, and turns over on the way. What is on its back arrives with `show`. */
  take(el: HTMLElement) {
    const slab = this.slabs.get(el);
    if (!slab || slab.busy === "hand") return;
    if (this.open && this.open !== slab) this.landed(this.open);
    this.begin(slab);
  }

  private begin(slab: Slab) {
    this.open = slab;
    if (slab.busy !== "back") { put(slab.turn, 0); slab.onEdge?.(); slab.onEdge = null; slab.copy ??= this.copyOf(slab); }
    slab.busy = "open";
    this.middle(slab);
    Object.assign(slab.hold, { k: 92, d: 17, to: 1 });
    slab.turn.to = Math.PI;
    this.dim.to = 1;
    this.view.dataset.busy = "open";
    this.wake();
  }

  /** The page at `path` is ready to be the back of the tile that opens it. */
  show(page: HTMLElement, path: string) {
    const asked = this.open?.busy === "open" && !this.open.page ? this.open : null;
    const link = [...this.slabs.values()].find(({ el }) => ownPath(el?.querySelector("a.uc-open")?.getAttribute("href") ?? "") === path);
    const slab = asked ?? (this.open?.busy === "back" ? this.open : link) ?? new Slab(null, "paper");
    if (this.open && this.open !== slab) this.landed(this.open);
    if (slab.page && slab.page !== page) slab.page.remove();
    const now = !asked && !slab.busy;
    if (!asked) this.begin(slab);
    slab.page = page;
    this.middle(slab);
    if (!slab.el) slab.settle({ x: slab.hand.x - this.origin.x, y: slab.hand.y - this.origin.y, w: slab.hand.w, h: slab.hand.h }, true);
    // Someone who came straight to this address finds it open.
    if (now) { put(slab.hold, 1); put(slab.turn, Math.PI); put(this.dim, 1); }
    if (this.W) this.paint();
    this.wake();
  }

  /** The page closes. A picture of it goes back with the tile, so what is behind can be used at once. */
  hide(page: HTMLElement) {
    const slab = this.open;
    if (!slab || slab.page !== page) return;
    slab.page = null;
    delete this.view.dataset.busy;
    this.dim.to = 0;
    if (!slab.el || !this.slabs.has(slab.el) || this.still) { this.landed(slab); this.wake(); return; }
    const copy = page.cloneNode(true);
    if (copy instanceof HTMLElement) {
      const [from, to] = [page, copy].map(node => [...node.querySelectorAll<HTMLElement>("*")]) as [HTMLElement[], HTMLElement[]];
      copy.dataset.copy = "";
      copy.inert = true;
      copy.ariaHidden = "true";
      copy.style.background = "";
      copy.removeAttribute("role");
      this.above.append(copy);
      for (const [i, node] of from.entries()) if (node.scrollTop) to[i]!.scrollTop = node.scrollTop;
      slab.page = copy;
    }
    slab.busy = "back";
    Object.assign(slab.hold, { k: 130, d: 22, to: 0 });
    slab.turn.to = 0;
    const link = slab.el.querySelector<HTMLElement>("a.uc-open");
    // Start can take the keyboard again only after this page is gone.
    requestAnimationFrame(() => { if (!document.activeElement || document.activeElement === document.body) link?.focus({ preventScroll: true }); });
    this.wake();
  }
}

const set = (el: HTMLElement, name: "transform" | "visibility" | "background" | "opacity" | "zIndex" | "clipPath" | "maskImage", value: string) => { if (el.style[name] !== value) el.style[name] = value; };
