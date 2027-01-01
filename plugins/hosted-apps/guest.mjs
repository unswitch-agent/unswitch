// Runs inside an app's own offline Linux VM, never on the computer itself. One JSON line in, one JSON line out.
// Unswitch sends the app's code and data with every request, so nothing in here has to last.
import { stripTypeScriptTypes } from "node:module";
import { createInterface } from "node:readline";

const write = process.stdout.write.bind(process.stdout);
let log = [];
const keep = (...words) => { if (log.length < 50) log.push(words.map(word => typeof word === "string" ? word : JSON.stringify(word)).join(" ").slice(0, 500)); };
// Only answers go to the output. What the app prints is its log.
for (const name of ["log", "info", "warn", "error", "debug"]) console[name] = keep;
process.stdout.write = () => true;
process.on("unhandledRejection", error => keep(`Unhandled: ${error?.message ?? error}`));

// Node in the VM knows English only, so the usual way to write a day as 2026-12-24 ("sv") gives 12/24/2026 there.
const two = number => String(number).padStart(2, "0");
const day = date => `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
const inWords = Date.prototype.toLocaleDateString;
Date.prototype.toLocaleDateString = function (locale, options) {
  return !options && /^(?:sv|en-CA)\b/.test(String(locale)) && !Number.isNaN(this.getTime()) ? day(this) : inWords.call(this, locale, options);
};

let loaded = { code: undefined, app: undefined };
async function load(code) {
  if (loaded.code !== code) {
    const script = stripTypeScriptTypes(code);
    const { default: app } = await import(`data:text/javascript;base64,${Buffer.from(script).toString("base64")}`);
    if (!app || typeof app !== "object") throw new Error("The code must have `export default { data, tile, screen, on }`.");
    for (const name of ["tile", "screen"]) if (typeof app[name] !== "function") throw new Error(`The app needs a \`${name}\` function.`);
    loaded = { code, app };
  }
  return loaded.app;
}

const where = error => {
  const at = /data:text\/javascript[^)\s]*?:(\d+):\d+/.exec(String(error?.stack ?? ""))?.[1];
  return `${error?.name ?? "Error"}: ${error?.message ?? error}${at ? ` (line ${at})` : ""}`.replace(/data:text\/javascript;base64,[\w+/=]+/g, "the app").slice(0, 1_000);
};

async function answer({ code, data, action, input, results, failed, only, now, zone, language }) {
  process.env.TZ = zone;
  const app = await load(code);
  if (app.reads !== undefined && (typeof app.reads !== "function" || typeof app.receive !== "function")) throw new Error("An app with `reads` needs a `receive` function, and both must be functions.");
  const today = new Date(now), about = { now: today, today: day(today), day, language };
  // Asked only of a VM that was just started, so the code can't have kept anything the person entered.
  if (only === "reads") return { reads: await app.reads?.(about) };
  const state = data === undefined ? structuredClone(app.data ?? {}) : data;
  if (action !== undefined) {
    const run = app.on && Object.hasOwn(app.on, action) ? app.on[action] : undefined;
    if (typeof run !== "function") throw new Error(`There is no action called "${action}" in \`on\`.`);
    await run(state, input ?? {}, about);
  }
  if (results !== undefined) {
    if (!app.reads) throw new Error("There are results, but the app has no `reads`.");
    await app.receive(state, results, { ...about, failed: failed ?? [] });
  }
  return { reads: !!app.reads, data: state, screen: await app.screen(state, about), tile: await app.tile(state, about), actions: Object.keys(app.on ?? {}) };
}

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const { id, ...request } = JSON.parse(line);
  log = [];
  let reply;
  try { reply = { ok: true, ...await answer(request) }; } catch (error) { reply = { ok: false, error: where(error) }; }
  let text;
  try { text = JSON.stringify({ id, ...reply, log }); } catch (error) { text = JSON.stringify({ id, ok: false, error: where(error), log }); }
  write(`${text}\n`);
}
