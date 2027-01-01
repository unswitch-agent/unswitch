// Guesses which visible control comes next: first by counting what was clicked before in the same place,
// then with Beveridge's guess for whatever the count leaves open.

export interface Control {
  role: string;
  label: string;
}

export interface Place {
  bundleId: string;
  window: string;
}

/** One click, as it is kept: where, what was clicked, and what else was there. */
export interface Click extends Place {
  at: number;
  app: string;
  clicked: string;
  /** Keys of the controls that were visible, or none when the clicked one wasn't among them. */
  visible: string[];
  /** Made with a numbered hint, so it says nothing about how good the guesses are. */
  hint: boolean;
  /** Place of the clicked control in each list, from 1, or 0 when it wasn't in it. Missing when there was no such list. */
  countRank?: number;
  blendRank?: number;
  /** How long reading the screen and ranking took. */
  scanMs?: number;
  rankMs?: number;
}

/** Numbers change from one visit to the next ("Inbox (12)"), so they don't tell two controls apart. */
const plain = (text: string) => text.replace(/\d+([.,:]\d+)*/g, "#").replace(/\s+/g, " ").trim();
export const controlKey = ({ role, label }: Control) => `${role.replace(/^AX/, "")}|${plain(label)}`;
export const placeOf = ({ bundleId, window }: Place): Place => ({ bundleId, window: plain(window) });

const CHAIN_MS = 10 * 60_000;
type Counts = Map<string, Map<string, number>>;

/** From the most to the least specific: what followed the last click here, anywhere in the app, in this window, in this app. */
function contexts({ bundleId, window }: Place, previous: string): string[] {
  return [
    ...(previous ? [`${bundleId}\n${window}\n>${previous}`, `${bundleId}\n>${previous}`] : []),
    `${bundleId}\n${window}`,
    bundleId,
  ];
}

export class ClickCount {
  private counts: Counts = new Map();
  private last: { key: string; at: number } | null = null;

  constructor(clicks: readonly Click[] = []) {
    for (const click of clicks) this.add(click);
  }

  private previous(now: number): string {
    return this.last && now - this.last.at < CHAIN_MS ? this.last.key : "";
  }

  add(click: Pick<Click, "bundleId" | "window" | "clicked" | "at">): void {
    for (const context of contexts(click, this.previous(click.at))) {
      const seen = this.counts.get(context) ?? new Map<string, number>();
      seen.set(click.clicked, (seen.get(click.clicked) ?? 0) + 1);
      this.counts.set(context, seen);
    }
    this.last = { key: `${click.bundleId}|${click.clicked}`, at: click.at };
  }

  /**
   * A probability for each key. Each context passes on to the next what it can't tell (Witten-Bell), and the last one
   * passes it on to `base`, which is the model's guess or nothing. `seen` says which ones were clicked before in this app.
   */
  score(place: Place, keys: readonly string[], now: number, base?: readonly number[]): { scores: number[]; seen: boolean[] } {
    let scores = keys.map((_, i) => base?.[i] ?? 1 / Math.max(keys.length, 1));
    for (const context of contexts(place, this.previous(now)).reverse()) {
      const seen = this.counts.get(context);
      if (!seen) continue;
      const here = new Map([...new Set(keys)].flatMap(key => seen.has(key) ? [[key, seen.get(key)!] as const] : []));
      if (!here.size) continue;
      const total = [...here.values()].reduce((sum, n) => sum + n, 0);
      scores = scores.map((score, i) => ((here.get(keys[i]!) ?? 0) + here.size * score) / (total + here.size));
    }
    const inApp = this.counts.get(place.bundleId);
    return { scores, seen: keys.map(key => inApp?.has(key) === true) };
  }
}

/** Indexes of the controls, best first. Two with the same name count once, as the first of them. */
export function order(keys: readonly string[], scores: readonly number[]): number[] {
  return keys.map((_, i) => i).filter(i => keys.indexOf(keys[i]!) === i).sort((a, b) => scores[b]! - scores[a]! || a - b);
}

export interface Accuracy {
  clicks: number;
  first: number;
  top5: number;
}

export interface Stats {
  recorded: number;
  byHint: number;
  /** Clicks on something that wasn't in the list of visible controls. */
  notListed: number;
  count: Accuracy;
  blend: Accuracy;
  /** The count alone, on the clicks that the model ranked too, so that the two can be compared. */
  countOnSame: Accuracy;
  scanMs: number | null;
  rankMs: number | null;
}

const median = (values: number[]) => values.length ? values.sort((a, b) => a - b)[values.length >> 1]! : null;
const accuracy = (ranks: (number | undefined)[]): Accuracy => {
  const known = ranks.filter(rank => rank !== undefined);
  return { clicks: known.length, first: known.filter(rank => rank === 1).length, top5: known.filter(rank => rank >= 1 && rank <= 5).length };
};

export function stats(clicks: readonly Click[]): Stats {
  const own = clicks.filter(click => !click.hint), times = (pick: (click: Click) => number | undefined) => median(clicks.map(pick).filter(ms => ms !== undefined));
  return {
    recorded: clicks.length,
    byHint: clicks.length - own.length,
    notListed: own.filter(click => !click.visible.length).length,
    count: accuracy(own.map(click => click.countRank)),
    blend: accuracy(own.map(click => click.blendRank)),
    countOnSame: accuracy(own.filter(click => click.blendRank !== undefined).map(click => click.countRank)),
    scanMs: times(click => click.scanMs),
    rankMs: times(click => click.rankMs),
  };
}
