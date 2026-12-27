// Draws one picture of the wall on the graphics chip. Room decides what is in it.
import { plaster, windowAndLeaves } from "./pictures";
import type { Picture } from "./pictures";
import type { Rgb } from "./numbers";
import { EYE, fragment, MAX, SHAPE_VERTEX, SLAB, SLAB_VERTEX, WALL, WALL_VERTEX } from "./shaders";

/** The numbers for one slab: where it is, its size, its color, and how it takes the light. */
export const SLAB_NUMBERS = 28;

export type Frame = readonly [left: number, top: number, width: number, height: number];

export interface Picturing {
  look: 1 | 2 | 3;
  /** The part of the window that the page has. The middle of it is the middle of the picture. */
  width: number;
  height: number;
  /** The whole wall, which goes on behind the side menu and side panels: its corner from the corner of the page, and its size. */
  whole: Frame;
  /** How many slabs, and how many of them are in front, so they never fade at the edges of the page. */
  count: number;
  first: number;
  slabs: Float32Array;
  /** For the shadows: the middle and half size of each slab, and how near it is. */
  spots: Float32Array;
  depths: Float32Array;
  glows: Float32Array;
  /** The three large shapes on the wall. */
  shapes: Float32Array;
  shapeSizes: Float32Array;
  shapeColors: Float32Array;
  eye: readonly [number, number];
  /** Where shadows fall, for each pixel of height. */
  fall: readonly [number, number];
  soft: number;
  wall: number;
  time: number;
  dim: number;
  /** How much of the light is for reading by. */
  reading: number;
  /** How quickly the page moves, from 0 to 1. */
  rush: number;
  bevel: number;
  sun: Rgb;
  sky: Rgb;
  from: Rgb;
  near: Rgb;
  far: Rgb;
  window: readonly [number, number, number, number];
  /** The top edge, how far it fades, the bottom edge, and how far that fades. */
  edges: readonly [number, number, number, number];
}

export interface Light {
  canvas: HTMLCanvasElement;
  /** Gets a look ready before it is needed. */
  prepare: (look: 1 | 2 | 3) => void;
  resize: (width: number, height: number, ratio: number) => void;
  draw: (picture: Picturing) => void;
}

type Names = Record<string, WebGLUniformLocation | null>;
interface Program { program: WebGLProgram; at: Names }

function build(canvas: HTMLCanvasElement): Light | null {
  const gl = canvas.getContext("webgl2", { alpha: false, antialias: true, powerPreference: "high-performance" });
  if (!gl) return null;

  const shader = (type: number, source: string) => {
    const made = gl.createShader(type);
    if (!made) throw new Error("The light did not start.");
    gl.shaderSource(made, source);
    gl.compileShader(made);
    return made;
  };
  const link = (vertex: string, body: string, look: number, names: readonly string[]): Program => {
    const program = gl.createProgram(), a = shader(gl.VERTEX_SHADER, vertex), b = shader(gl.FRAGMENT_SHADER, fragment(look, body));
    gl.attachShader(program, a);
    gl.attachShader(program, b);
    for (const [i, name] of names.entries()) gl.bindAttribLocation(program, i, name);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getShaderInfoLog(a) || gl.getShaderInfoLog(b) || gl.getProgramInfoLog(program) || "The light did not start.");
    const at: Names = {}, count: number = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < count; i++) {
      const name = gl.getActiveUniform(program, i)?.name;
      if (name) at[name.replace("[0]", "")] = gl.getUniformLocation(program, name);
    }
    return { program, at };
  };
  const sets = new Map<number, { wall: Program; slab: Program; shape: Program }>();
  const setOf = (look: number) => {
    let set = sets.get(look);
    if (!set) sets.set(look, set = {
      wall: link(WALL_VERTEX, WALL, look, ["aQ"]),
      slab: link(SLAB_VERTEX, SLAB, look, ["aC", "aN", "aR", "aT", "iM0", "iM1", "iM2", "iM3", "iS", "iCol", "iE"]),
      shape: link(SHAPE_VERTEX, SLAB, look, ["aP", "aNn", "aS"]),
    });
    return set;
  };

  const buffer = (data: Float32Array<ArrayBuffer> | Uint16Array<ArrayBuffer>, target: number = gl.ARRAY_BUFFER) => {
    gl.bindBuffer(target, gl.createBuffer());
    gl.bufferData(target, data, gl.STATIC_DRAW);
  };
  const point = (index: number, size: number, stride: number, at: number, every = 0) => {
    gl.enableVertexAttribArray(index);
    gl.vertexAttribPointer(index, size, gl.FLOAT, false, stride * 4, at * 4);
    gl.vertexAttribDivisor(index, every);
  };

  // One rounded slab for every size: corners keep their shape, and only the straight parts stretch.
  const corner: number[][] = [], rings: number[][] = [], verts: number[] = [], order: number[] = [];
  for (const [sx, sy, from] of [[1, 1, 0], [-1, 1, 90], [-1, -1, 180], [1, -1, 270]] as const) for (let i = 0; i <= 6; i++) {
    const a = (from + i * 15) * Math.PI / 180;
    corner.push([sx, sy, Math.cos(a), Math.sin(a)]);
  }
  for (const side of [1, -1]) for (let j = 0; j <= 4; j++) {
    const a = (side > 0 ? j : 4 - j) / 4 * Math.PI / 2;
    rings.push([1 - Math.sin(a), side, 1 - Math.cos(a), Math.sin(a), Math.cos(a)]);
  }
  for (const ring of rings) for (const place of corner) verts.push(...place, ...ring);
  const n = corner.length;
  for (let j = 0; j < rings.length - 1; j++) for (let i = 0; i < n; i++) {
    const a = j * n + i, b = j * n + (i + 1) % n;
    order.push(a, b, a + n, b, b + n, a + n);
  }
  for (const [side, base] of [[1, 0], [-1, (rings.length - 1) * n]] as const) {
    const middle = verts.length / 9;
    verts.push(0, 0, 0, 0, 1, side, 0, 0, 1);
    for (let i = 0; i < n; i++) order.push(middle, base + i, base + (i + 1) % n);
  }
  const slabs = gl.createVertexArray();
  gl.bindVertexArray(slabs);
  buffer(new Float32Array(verts));
  point(0, 2, 9, 0);
  point(1, 2, 9, 2);
  point(2, 3, 9, 4);
  point(3, 2, 9, 7);
  buffer(new Uint16Array(order), gl.ELEMENT_ARRAY_BUFFER);
  const perSlab = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, perSlab);
  gl.bufferData(gl.ARRAY_BUFFER, MAX * SLAB_NUMBERS * 4, gl.DYNAMIC_DRAW);

  const wall = gl.createVertexArray();
  gl.bindVertexArray(wall);
  buffer(new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]));
  point(0, 2, 2, 0);

  const across = [[-1, 0, 0, 0, -1, 0, 0]], B = 3, uv: number[] = [], shapeOrder: number[] = [];
  for (let i = 0; i <= 3; i++) { const a = i / 3 * Math.PI / 2; across.push([-1, B * (1 - Math.cos(a)), 1, B * (1 - Math.sin(a)), -Math.cos(a), Math.sin(a), 0]); }
  for (let i = 3; i >= 0; i--) { const a = i / 3 * Math.PI / 2; across.push([1, -B * (1 - Math.cos(a)), 1, B * (1 - Math.sin(a)), Math.cos(a), Math.sin(a), 0]); }
  across.push([1, 0, 0, 0, 1, 0, 0]);
  const along = [-1, -1e-4, ...Array.from({ length: 41 }, (_, i) => i / 40), 1.0001, 2], m = across.length;
  for (const s of along) for (const [w = 0, px = 0, z = 0, drop = 0, nx = 0, nz = 0] of across) uv.push(s, z, drop, nx, 0, nz, w, px);
  for (let j = 0; j < along.length - 1; j++) for (let i = 0; i < m - 1; i++) { const a = j * m + i; shapeOrder.push(a, a + 1, a + m, a + 1, a + m + 1, a + m); }
  for (const s of [-1, 2]) {
    const c = uv.length / 8;
    for (const [w, z] of [[-1, 0], [-1, 1], [1, 1], [1, 0]] as const) uv.push(s, z, 0, 0, 1, 0, w, 0);
    shapeOrder.push(c, c + 1, c + 2, c, c + 2, c + 3);
  }
  const shape = gl.createVertexArray();
  gl.bindVertexArray(shape);
  buffer(new Float32Array(uv));
  point(0, 3, 8, 0);
  point(1, 3, 8, 3);
  point(2, 2, 8, 6);
  buffer(new Uint16Array(shapeOrder), gl.ELEMENT_ARRAY_BUFFER);

  const texture = (unit: number, { width, height, data }: Picture, wrap: number) => {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
  };
  texture(1, plaster(256), gl.REPEAT);
  // Only Daylight has a window, and it takes a moment to draw.
  let sunny = false;
  const ready = (look: number) => {
    if (look === 2 && !sunny) { sunny = true; texture(0, windowAndLeaves(), gl.CLAMP_TO_EDGE); }
    return setOf(look);
  };
  gl.enable(gl.DEPTH_TEST);
  gl.depthFunc(gl.LEQUAL);
  gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

  const project = new Float32Array(16);
  let ratio = 1;
  return {
    canvas,
    prepare: look => { ready(look); },
    resize(width, height, next) {
      ratio = next;
      const w = Math.max(1, Math.round(width * ratio)), h = Math.max(1, Math.round(height * ratio));
      if (canvas.width !== w || canvas.height !== h) Object.assign(canvas, { width: w, height: h });
      gl.viewport(0, 0, w, h);
    },
    draw(p) {
      const set = ready(p.look), { width: W, height: H, eye: [ex, ey], whole: [left, top0, wide, high] } = p, cx = left + (wide - W) / 2, cy = top0 + (high - H) / 2;
      // A view that is sheared toward the eye: what lies in the plane of the tiles' faces never moves on the screen.
      const back = -900, front = EYE * 0.93, wb = 1 - back / EYE, wf = 1 - front / EYE, a = (wb + wf) / (back - front), b = wb - a * back;
      project.set([2 / wide, 0, 0, 0, 0, -2 / high, 0, 0, 2 / wide * (ex + cx / EYE), -2 / high * (ey + cy / EYE), a, -1 / EYE, -2 / wide * cx, 2 / high * cy, b, 1]);
      const choose = ({ program, at }: Program) => {
        gl.useProgram(program);
        gl.uniformMatrix4fv(at.uVP!, false, project);
        gl.uniform1i(at.uN ?? null, p.count);
        gl.uniform4fv(at.uA ?? null, p.spots);
        gl.uniform4fv(at.uB ?? null, p.depths);
        gl.uniform3fv(at.uC ?? null, p.glows);
        gl.uniform4fv(at.uU ?? null, p.shapes);
        gl.uniform4fv(at.uK ?? null, p.shapeSizes);
        gl.uniform3fv(at.uUc ?? null, p.shapeColors);
        gl.uniform2f(at.uD ?? null, ...p.fall);
        gl.uniform2f(at.uView ?? null, W, H);
        gl.uniform1f(at.uTop ?? null, high + top0);
        gl.uniform1f(at.uSoft ?? null, p.soft);
        gl.uniform1f(at.uWall ?? null, p.wall);
        gl.uniform1f(at.uWallV ?? null, p.wall);
        gl.uniform1f(at.uT ?? null, p.time);
        gl.uniform1f(at.uDim ?? null, p.dim);
        gl.uniform1f(at.uRead ?? null, p.reading);
        gl.uniform1f(at.uRush ?? null, p.rush);
        gl.uniform1f(at.uPixel ?? null, 1 / ratio);
        gl.uniform3f(at.uSun ?? null, ...p.sun);
        gl.uniform3f(at.uAmb ?? null, ...p.sky);
        gl.uniform3f(at.uL ?? null, ...p.from);
        gl.uniform3f(at.uEye ?? null, -ex * EYE, -ey * EYE, EYE);
        gl.uniform3f(at.uBg0 ?? null, ...p.near);
        gl.uniform3f(at.uBg1 ?? null, ...p.far);
        gl.uniform4f(at.uCk ?? null, ...p.window);
        gl.uniform4f(at.uFade ?? null, ...p.edges);
        gl.uniform1i(at.uCookie ?? null, 0);
        gl.uniform1i(at.uGrain ?? null, 1);
        gl.uniform1f(at.uBevel ?? null, p.bevel);
        return at;
      };
      /** Slabs from one to another, all of them or only what is between two heights. */
      const some = (first: number, count: number, from = top0, to = top0 + high, fading = false, x = 0, w = canvas.width) => {
        if (count < 1 || to <= from) return;
        const at = choose(set.slab);
        gl.uniform1i(at.uMeU ?? null, -1);
        gl.uniform1i(at.uFirst ?? null, first);
        gl.uniform1f(at.uFading ?? null, fading ? 1 : 0);
        gl.bindVertexArray(slabs);
        gl.bindBuffer(gl.ARRAY_BUFFER, perSlab);
        for (let i = 0; i < 7; i++) point(4 + i, 4, SLAB_NUMBERS, first * SLAB_NUMBERS + i * 4, 1);
        const foot = Math.round((high + top0 - to) * ratio), head = Math.round((high + top0 - from) * ratio);
        gl.enable(gl.SCISSOR_TEST);
        gl.scissor(x, foot, w, Math.max(0, head - foot));
        gl.drawElementsInstanced(gl.TRIANGLES, order.length, gl.UNSIGNED_SHORT, 0, count);
        gl.disable(gl.SCISSOR_TEST);
      };
      gl.clear(gl.DEPTH_BUFFER_BIT);
      gl.bindBuffer(gl.ARRAY_BUFFER, perSlab);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, p.slabs, 0, p.count * SLAB_NUMBERS);
      const [top, topFade, bottom, bottomFade] = p.edges, rest = p.count - p.first, start = Math.max(0, top + topFade), end = Math.min(H, bottom - bottomFade);
      // Tiles stay on their page when it slides away.
      const x = Math.round(-left * ratio), w = Math.round(W * ratio);
      some(0, p.first);
      some(p.first, rest, start, end, false, x, w);
      if (p.look !== 3) {
        const at = choose(set.shape);
        gl.uniform1f(at.uFading ?? null, 0);
        gl.bindVertexArray(shape);
        for (let i = 0; i < 3; i++) {
          gl.uniform1i(at.uMeU ?? null, i);
          gl.uniform4fv(at.uMe ?? null, p.shapes, i * 4, 4);
          gl.uniform4fv(at.uMk ?? null, p.shapeSizes, i * 4, 4);
          gl.uniform3fv(at.uMc ?? null, p.shapeColors, i * 3, 3);
          gl.drawElements(gl.TRIANGLES, shapeOrder.length, gl.UNSIGNED_SHORT, 0);
        }
      }
      const at = choose(set.wall);
      gl.uniform2f(at.uSize ?? null, (wide / 2 + Math.abs(cx)) * 1.7, (high / 2 + Math.abs(cy)) * 1.7);
      gl.bindVertexArray(wall);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      // Last, the narrow parts where tiles fade out. The wall is behind them already.
      gl.enable(gl.BLEND);
      some(p.first, rest, Math.max(0, top), Math.min(start, H), true, x, w);
      some(p.first, rest, Math.max(0, end), Math.min(H, bottom), true, x, w);
      gl.disable(gl.BLEND);
    },
  };
}

let kept: Light | null = null;

/** The one light of the app. It is kept while another page is open, because starting it takes a moment. Null where the device can't draw it. */
export function theLight(): Light | null {
  if (kept) return kept;
  const canvas = document.createElement("canvas");
  canvas.className = "scene-light";
  try { kept = build(canvas); } catch (error) { console.error("The light did not start", error); }
  return kept;
}

/** The graphics chip gave up. The next one who asks gets a fresh light. */
export const forgetLight = () => { kept = null; };

interface Painter { order: number; again: () => void }
const painters: Painter[] = [];

/** Shows the light in `behind`, which is behind the whole app. */
export function placeLight({ canvas }: Light, behind: HTMLElement): () => void {
  behind.append(canvas);
  painters.at(-1)?.again();
  return () => { if (canvas.parentElement === behind) canvas.remove(); };
}

/** One paints at a time: the page in front. The one before it goes on when that is gone, and `again` tells it to. */
export function paintLight(order: number, again: () => void): { first: () => boolean; stop: () => void } {
  const me = { order, again };
  painters.push(me);
  painters.sort((a, b) => a.order - b.order);
  return { first: () => painters.at(-1) === me, stop: () => { painters.splice(painters.indexOf(me), 1); painters.at(-1)?.again(); } };
}
