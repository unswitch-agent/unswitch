// Turns what the macOS helper reports into recorded clicks and numbered hints.

import { matchConsentPhrase, matchDestructivePhrase } from "../../server/desktop/guardrails.ts";
import { scrubLogMessage } from "../../server/store/private.ts";
import { type Click, ClickCount, controlKey, type Control, order, placeOf } from "./rank.ts";

/** The model takes about twice as long for twice as many. */
const MODEL_CONTROLS = 24;
/** A hint that comes later than this is worse than one from the count alone. */
const WAIT_MS = 300;
const SCREENS = 8;
const HINTS = 5;
const KINDS: Record<string, string> = {
  PopUpButton: "menu", MenuButton: "menu", CheckBox: "checkbox", RadioButton: "option", TextField: "text field", TextArea: "text field",
  ComboBox: "text field", MenuItem: "menu item", MenuBarItem: "menu", DisclosureTriangle: "expander", Link: "link", Button: "button",
};

interface Screen {
  app: string;
  bundleId: string;
  window: string;
  controls: Control[];
  keys: string[];
  scanMs: number;
  /** Keys, best first. */
  count: string[];
  blend?: string[];
  rankMs?: number;
}

export interface HintsDeps {
  clicks: readonly Click[];
  keep: (click: Click) => void;
  show: (screen: number, picks: { index: number; confirm: boolean }[]) => void;
  /** Null while the model isn't loaded. */
  model: () => ((state: string, options: { name: string; kind: string }[]) => Promise<number[]>) | null;
  now?: () => number;
}

const words = (key: string) => {
  const split = key.indexOf("|");
  return { name: key.slice(split + 1), kind: KINDS[key.slice(0, split)] ?? "control" };
};
const isControl = (item: unknown): item is [string, string] => Array.isArray(item) && typeof item[0] === "string" && typeof item[1] === "string";
const text = (value: unknown) => typeof value === "string" ? value : "";
const number = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : -1;

export class Hints {
  private readonly count: ClickCount;
  private readonly screens = new Map<number, Screen>();
  private readonly recent: { at: number; bundleId: string; key: string }[];
  private latest = -1;
  private busy: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: HintsDeps) {
    this.count = new ClickCount(deps.clicks);
    this.recent = deps.clicks.slice(-5).map(click => ({ at: click.at, bundleId: click.bundleId, key: click.clicked }));
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  onEvent(event: Record<string, unknown>): void {
    if (event.event === "next_clicks_click") this.onClick(event);
    else if (event.event === "next_clicks_screen") void this.onScreen(event).catch(err => console.warn("[next-clicks]", scrubLogMessage(err)));
  }

  private async onScreen(event: Record<string, unknown>): Promise<void> {
    const id = number(event.screen), controls = (Array.isArray(event.controls) ? event.controls : []).filter(isControl).map(([role, label]) => ({ role, label }));
    if (id < 0 || !controls.length) return;
    const started = performance.now(), now = this.now();
    const place = placeOf({ bundleId: text(event.bundleId), window: text(event.window) }), keys = controls.map(controlKey);
    const { scores, seen } = this.count.score(place, keys, now);
    const screen: Screen = { ...place, app: text(event.app), controls, keys, scanMs: number(event.scanMs), count: order(keys, scores).filter(i => seen[i]).map(i => keys[i]!) };
    this.screens.set(id, screen);
    if (this.screens.size > SCREENS) this.screens.delete(this.screens.keys().next().value!);
    this.latest = id;

    const blending = this.blend(id, screen, place, now, started);
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([blending, new Promise(resolve => { timer = setTimeout(resolve, WAIT_MS); })]);
    clearTimeout(timer);
    screen.rankMs ??= performance.now() - started;
    // Somewhere new, every number would be a guess from names alone, so it stays clear until there were clicks in this app.
    if (this.latest !== id || !screen.count.length) return;
    this.deps.show(id, (screen.blend ?? screen.count).slice(0, HINTS).map(key => {
      const index = keys.indexOf(key), { label } = controls[index]!;
      return { index, confirm: matchDestructivePhrase(label) !== null || matchConsentPhrase(label) !== null };
    }));
  }

  /** Ranks the screen again with the model's guess underneath the count. One at a time, and only the newest screen. */
  private blend(id: number, screen: Screen, place: { bundleId: string; window: string }, now: number, started: number): Promise<void> {
    const run = this.busy.then(async () => {
      const model = this.deps.model();
      if (!model || this.latest !== id) return;
      const unique = [...new Set([...screen.count, ...screen.keys])].slice(0, MODEL_CONTROLS);
      const steps = this.recent.filter(step => now - step.at < 10 * 60_000).map(step => words(step.key)).map(({ name, kind }) => `\n- ${name} (${kind})`);
      const state = `App: ${screen.app}\nWindow: ${place.window}${steps.length ? `\nEarlier steps, oldest first:${steps.join("")}` : ""}`;
      const guess = await model(state, unique.map(words));
      const base = new Map(unique.map((key, i) => [key, guess[i] ?? 0]));
      const { scores } = this.count.score(place, screen.keys, now, screen.keys.map(key => base.get(key) ?? 0));
      screen.blend = order(screen.keys, scores).map(i => screen.keys[i]!);
      screen.rankMs = performance.now() - started;
    });
    this.busy = run.catch(err => console.warn("[next-clicks] the model could not rank a screen:", scrubLogMessage(err)));
    return this.busy as Promise<void>;
  }

  private onClick(event: Record<string, unknown>): void {
    const screen = this.screens.get(number(event.screen)), index = number(event.index);
    if (!screen || !text(event.label)) return;
    const clicked = controlKey({ role: text(event.role), label: text(event.label) }), at = this.now(), listed = index >= 0 && screen.keys[index] === clicked;
    const click: Click = {
      at, app: screen.app, bundleId: screen.bundleId, window: screen.window, clicked, visible: listed ? [...new Set(screen.keys)] : [], hint: event.hint === true,
      ...(listed ? { countRank: screen.count.indexOf(clicked) + 1 } : {}),
      ...(listed && screen.blend ? { blendRank: screen.blend.indexOf(clicked) + 1 } : {}),
      ...(screen.scanMs >= 0 ? { scanMs: Math.round(screen.scanMs) } : {}),
      ...(screen.rankMs !== undefined ? { rankMs: Math.round(screen.rankMs) } : {}),
    };
    this.count.add(click);
    this.recent.push({ at, bundleId: click.bundleId, key: clicked });
    if (this.recent.length > 5) this.recent.shift();
    this.deps.keep(click);
  }
}
