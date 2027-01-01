// The clicks that the next-clicks experiment (plugins/next-clicks) recorded, one sealed file a day. Nothing is written while the data folder isn't encrypted.

import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { DATA_DIR } from "./data-dir.ts";
import { privateDir, scrubLogMessage, writePrivate } from "./private.ts";
import { isSealed, seal, unseal } from "./sealed.ts";
import type { Click } from "../../plugins/next-clicks/rank.ts";

const KEEP_DAYS = 30;
const SAVE_MS = 20_000;
const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.enc$/;
const folder = join(DATA_DIR, "fastforward", "next-clicks");
const day = (at: number) => new Date(at).toISOString().slice(0, 10);

let clicks: Click[] | null = null;
let unsaved = new Set<string>();
let timer: NodeJS.Timeout | null = null;

const files = () => {
  try { return readdirSync(folder); } catch { return []; }
};

export function recordedClicks(): readonly Click[] {
  if (clicks) return clicks;
  // Without the key, nothing is read or written, and the clicks last only until Unswitch closes.
  clicks = [];
  if (!isSealed()) return clicks;
  const oldest = day(Date.now() - KEEP_DAYS * 86_400_000);
  for (const file of files().sort()) {
    const date = DAY_FILE.exec(file)?.[1];
    if (!date) continue;
    try {
      if (date < oldest) rmSync(join(folder, file), { force: true });
      else clicks.push(...JSON.parse(gunzipSync(unseal("next-clicks", file, readFileSync(join(folder, file)))).toString("utf8")) as Click[]);
    } catch (err) {
      console.warn("[next-clicks] a day of clicks could not be read:", scrubLogMessage(err));
    }
  }
  return clicks;
}

export function keepClick(click: Click): void {
  recordedClicks();
  clicks!.push(click);
  unsaved.add(day(click.at));
  timer ??= setTimeout(saveClicks, SAVE_MS).unref();
}

export function saveClicks(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  if (!clicks || !unsaved.size || !isSealed()) return;
  privateDir(join(DATA_DIR, "fastforward"));
  privateDir(folder);
  for (const date of unsaved) {
    const file = `${date}.enc`;
    writePrivate(join(folder, file), seal("next-clicks", file, gzipSync(JSON.stringify(clicks.filter(click => day(click.at) === date)))));
  }
  unsaved = new Set();
}

export function forgetClicks(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  clicks = [];
  unsaved = new Set();
  rmSync(folder, { recursive: true, force: true });
}
