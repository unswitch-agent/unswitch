// How the lit themes are drawn: slabs, a wall and their shadows, straight to the screen in one pass. No blur and no effects after it.
// Shadows are worked out for every point instead of looked up, so they are smooth and get softer with distance.

/** How far the eye is from the tiles, in pixels. */
export const EYE = 1400;
/** The most slabs in one picture. Tiles beyond it keep their plain color. */
export const MAX = 48;

const COMMON = `
precision highp float; precision highp int;
uniform int uN; uniform vec4 uA[${MAX}]; uniform vec4 uB[${MAX}]; uniform vec3 uC[${MAX}];
uniform vec4 uU[3]; uniform vec4 uK[3]; uniform vec3 uUc[3];
uniform vec2 uD; uniform vec2 uView; uniform float uTop, uSoft, uWall, uT, uDim, uRead, uRush, uPixel; uniform vec3 uSun, uAmb, uL, uEye, uBg0, uBg1; uniform vec4 uFade;
uniform sampler2D uCookie, uGrain; uniform vec4 uCk;
float sdB(vec2 p, vec2 h, float r){ vec2 q = abs(p) - h + r; return length(max(q, 0.)) + min(max(q.x, q.y), 0.) - r; }
float sdL(vec2 p, vec4 u){ p -= u.xy; return p.y < 0. ? length(vec2(abs(p.x) - u.z, max(-p.y - u.w, 0.))) : abs(length(p) - u.z); }
float sdU(vec2 p, vec4 u, float w){ p -= u.xy; return p.y < 0. ? max(abs(abs(p.x) - u.z) - w, -p.y - u.w) : abs(length(p) - u.z) - w; }
/* Tiles fade out under the names and above the message box, as their words do. */
float seen(){ float y = uTop - gl_FragCoord.y * uPixel; return clamp((y - uFade.x) / uFade.y, 0., 1.) * clamp((uFade.z - y) / uFade.w, 0., 1.); }
/* How much of the light reaches a point. */
float open(vec3 P, int me, int meU){
  float v = 1.; float dd = max(dot(uD, uD), 1e-4);
  for (int i = 0; i < uN; i++) {
    if (i == me) continue; vec4 b = uB[i]; float z1 = b.y - P.z; if (z1 < 1.5) continue;
    vec2 p = P.xy - uA[i].xy; float z = clamp(dot(p, uD) / dd, max(b.x - P.z, 0.), z1), w = .8 + z * uSoft; vec2 q = p - uD * z;
    if (any(greaterThan(abs(q), uA[i].zw + w))) continue;
    v -= 1. - smoothstep(-w, w, sdB(q, uA[i].zw, b.z)); if (v <= 0.) return 0.;
  }
  for (int i = 0; i < 3; i++) {
    if (i == meU) continue; float z1 = uK[i].y - P.z; if (z1 < 1.5) continue;
    float z = z1 * .75, w = .8 + z * uSoft; v -= 1. - smoothstep(-w, w, sdU(P.xy - uD * z, uU[i], uK[i].x));
  }
  return max(v, 0.);
}
/* The window can be out of focus. The smaller copies of its picture have the same light in all, with softer edges. */
float cookie(vec3 P, float blur){
  vec2 q = (P.xy + uD * (P.z - uWall) - uCk.xy) / uCk.zw; vec2 s = vec2(sin(uT * .9 + q.y * 9.), cos(uT * .7 + q.x * 7.)) * .007;
  /* Where people read, the shadows are lighter. */ return mix(textureLod(uCookie, q, blur).r * textureLod(uCookie, q + s, blur).g, 1., .3 * uRead);
}
vec3 neon(vec2 p){ vec3 c = vec3(0.); for (int i = 0; i < 3; i++) { float d = max(sdL(p, uU[i]) - uK[i].x, 0.); c += uUc[i] * (.95 * exp(-d / 13.) + .5 * exp(-d / 58.) + .17 * exp(-d / 210.)); } return c; }
float hash(vec2 p){ return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
vec3 done(vec3 c){ c = clamp(c, 0., 1.); c = mix(c * 12.92, 1.055 * pow(max(c, 1e-5), vec3(1. / 2.4)) - .055, step(.0031308, c)); return c + (hash(gl_FragCoord.xy) - .5) / 255.; }
`;

export const WALL_VERTEX = `#version 300 es
in vec2 aQ; uniform mat4 uVP; uniform vec2 uSize; uniform float uWallV; out vec3 vP;
void main(){ vP = vec3(aQ * uSize, uWallV); gl_Position = uVP * vec4(vP, 1.); }`;

export const WALL = `
in vec3 vP; out vec4 o;
void main(){
  vec3 P = vP, c; vec3 g = texture(uGrain, P.xy / 300.).rgb;
  float a = 0., f = seen(); vec3 spill = vec3(0.);
  for (int i = 0; i < uN; i++) { vec2 q = abs(P.xy - uA[i].xy) - uA[i].zw; float d = length(max(q, 0.)) + min(max(q.x, q.y), 0.); if (d > 130.) continue; float up = clamp(1. - (uB[i].x - uWall) / 150., 0., 1.); a = max(a, (1. - smoothstep(-26., 30., d)) * up); spill += uC[i] * exp(-max(d, 0.) / 24.) * up; }
  a *= f; spill *= f;
#if LOOK == 1
  float t = length((P.xy - vec2(-.22 * uView.x, -.5 * uView.y - 112.)) / vec2(1.5 * uView.x, 544.)); c = mix(uBg0, uBg1, clamp(t, 0., 1.));
  c *= 1. - .30 * (1. - mix(1., open(P, -1, -1), f)) - .10 * a;
#elif LOOK == 2
  vec3 n = normalize(vec3((g.rg - .5) * .42, 1.)); float v = mix(1., open(P, -1, -1), f) * cookie(P, 0.);
  c = uBg1 * (uAmb * (1. - .42 * a) + uSun * v * max(dot(n, uL), 0.) / uL.z) * (.985 + .03 * g.b);
#else
  float rough = .8 + .4 * g.b + (g.r - .5) * .5; c = uBg1 * (.8 + .4 * g.b) + neon(P.xy) * .34 * (1. - .5 * uRead) * rough + spill * .16 * rough;
  for (int i = 0; i < 3; i++) { float d = sdL(P.xy, uU[i]), r = uK[i].x, k = 1. - smoothstep(r - 1.2, r + .6, d); vec3 hot = mix(uUc[i], vec3(1.), .30 + .62 * (1. - smoothstep(0., r, d))); c = mix(c, hot, k * (1. - .94 * uRead)); }
#endif
  o = vec4(done(c * mix(1., .4, uDim)), 1.);
}`;

export const SLAB_VERTEX = `#version 300 es
in vec2 aC; in vec2 aN; in vec3 aR; in vec2 aT; in vec4 iM0; in vec4 iM1; in vec4 iM2; in vec4 iM3; in vec4 iS; in vec4 iCol; in vec4 iE;
uniform mat4 uVP; uniform float uBevel; uniform int uFirst; out vec3 vP; out vec3 vN; out vec4 vC; out vec4 vE; out vec2 vUv; flat out int vI;
void main(){
  float b = min(uBevel, iS.w); vec2 p = aC * (iS.xy - iS.w) + aN * (iS.w - b * aR.x); mat4 M = mat4(iM0, iM1, iM2, iM3);
  vec4 w = M * vec4(p, aR.y * (iS.z - b * aR.z), 1.); vP = w.xyz; vN = mat3(M) * vec3(aN * aT.x, aR.y * aT.y); vC = iCol; vE = iE; vUv = p / iS.xy; vI = gl_InstanceID + uFirst; gl_Position = uVP * w;
}`;

/** The large U on the wall: the same cross-section with soft edges, along two legs and an arc. */
export const SHAPE_VERTEX = `#version 300 es
in vec3 aP; in vec3 aNn; in vec2 aS; uniform mat4 uVP; uniform vec4 uMe; uniform vec4 uMk; uniform vec3 uMc; uniform float uWallV; out vec3 vP; out vec3 vN; out vec4 vC; out vec4 vE; out vec2 vUv; flat out int vI;
void main(){
  float s = aP.x, r = uMe.z + aS.x * uMk.x + aS.y; vec2 p; vec2 out2;
  if (s < 0.) { p = vec2(-r, s * uMe.w); out2 = vec2(-1., 0.); } else if (s > 1.) { p = vec2(r, (1. - s) * uMe.w); out2 = vec2(1., 0.); } else { float a = 3.14159265 * (1. - s); out2 = vec2(cos(a), sin(a)); p = out2 * r; }
  vP = vec3(p + uMe.xy, mix(uWallV, uMk.y, aP.y) - aP.z); vN = normalize(vec3(out2 * aNn.x + vec2(0., -aNn.y), aNn.z)); vC = vec4(uMc, 0.); vE = vec4(0., .05, 0., 0.); vUv = vec2(0.); vI = -1; gl_Position = uVP * vec4(vP, 1.);
}`;

export const SLAB = `
in vec3 vP; in vec3 vN; in vec4 vC; in vec4 vE; in vec2 vUv; flat in int vI; uniform int uMeU; uniform float uFading; out vec4 o;
void main(){
  vec3 P = vP, N = normalize(vN), V = normalize(uEye - P), col = vC.rgb, c; float hand = vC.a, side = 1. - max(N.z, 0.);
#if LOOK == 1
  float g = clamp(((dot(vUv, vec2(.342, .94)) / 1.282 + 1.) * .5 - .3) / .7, 0., 1.); vec3 dusk = vE.y > .1 ? vec3(0.) : uSun;
  c = mix(col, dusk, g * vE.y * (1. - hand)) * mix(1., .80 + .2 * open(P, vI, uMeU), 1. - hand);
  c = mix(c, c * (.62 - .34 * N.y) + max(-N.y, 0.) * .10 * (.2 + col), smoothstep(.02, .8, side));
#elif LOOK == 2
  float v = open(P, vI, uMeU) * cookie(P, vI < 0 ? 0. : 7. * uRush); if (vI >= 0) v = mix(.30, 1., v); v = mix(v, 1., hand);
  float low = mix(1., mix(.42, 1., clamp((P.z - uWall) / 46., 0., 1.)), side);
  vec3 amb = uAmb * mix(1., .80 - .45 * N.y, side) * low; float ndl = clamp(dot(N, uL) / uL.z, 0., 1.7);
  c = col * (amb + uSun * v * ndl);
  if (hand < .5) { vec3 R = reflect(-V, N); vec2 w = R.xy / max(R.z, .25) - vec2(-.34, -.30); float win = smoothstep(.46, .10, abs(w.x)) * smoothstep(.40, .08, abs(w.y)); c += win * .045 * (1. - side) * step(.1, vE.y); }
  /* Words can cross the edge of a shape on the wall, so where people read it is no darker than a shadow. */ if (vI < 0) c = mix(c, max(c, col * .5), uRead);
  vec3 H = normalize(uL + V); c += uSun * (pow(max(dot(N, H), 0.), 70.) * .42 * v) * smoothstep(.02, .3, side);
  c += vec3(.75, .85, 1.) * pow(1. - max(dot(N, V), 0.), 4.) * .16 * max(-N.y + .4, 0.) * low;
#else
  vec3 n = neon(P.xy + N.xy * 26.); float lit = .98 + .16 * (1. - hand) * (-vUv.y * .5);
  c = col * lit; c = mix(c, col * .34 + n * .55, smoothstep(.03, .75, side)); c += n * side * (1. - side) * 1.5 + n * .035 * (1. - hand);
#endif
  o = vec4(done(c * mix(1., .4, uDim * (1. - vE.x))), uFading > .5 ? seen() : 1.);
}`;

export const fragment = (look: number, body: string) => `#version 300 es\n#define LOOK ${look}\n${COMMON}${body}`;
