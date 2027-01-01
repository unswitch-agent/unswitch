// Keeps apps and runs them. An app's page, tile and data change only after everything it answered has been checked,
// so what is shown is always the last version that worked.
import { isDeepStrictEqual } from "node:util";
import { type TileContent, type TileSize } from "@unswitch/cards/tiles";
import { type AppPart, type AppVersion, type AppView, MAX_APP_ABOUT, MAX_APP_CODE, MAX_APP_DATA, MAX_APP_VERSIONS, MAX_APPS } from "./types.ts";
import { isRecord } from "../../shared/record.ts";
import type { TileId } from "../../shared/tiles.ts";
import type { Chat } from "../../shared/types.ts";
import { createKeyedLock } from "../../server/core/async-lock.ts";
import { save, user, type UserState } from "../../server/store/db.ts";
import { copiedEvidence } from "../../server/disclosure/model-transfer.ts";
import { canScheduleConnector } from "../../server/schedules/connectors.ts";
import { placeTile, readTile, saveTile, type TileChange } from "../../server/tiles/store.ts";
import { readScreen, readTileFace, refuseBroken } from "./parts.ts";
import { type AppReads, readWanted } from "./reads.ts";
import { AppFault, type AppAnswer, type AppStep, runApp, stopApp } from "./vm.ts";

/** Everything kept about one app. Its name is the tile's title. */
export interface HostedApp {
  /** What it should do, in the person's words. */
  about: string;
  code: string;
  data: unknown;
  screen: AppPart[];
  /** Newest first, and the first one is in use. */
  versions: (AppVersion & { code: string })[];
  /** The data as it was before the version in use first ran. */
  dataBefore?: unknown;
  error?: string;
  log?: string[];
  paused?: true;
  /** Set while the version in use reads from connections (refresh.ts). */
  reads?: true;
  refresh?: Refresh;
}

export interface Refresh {
  /** When the app last got something. */
  at?: number;
  /** When this version last asked. */
  tried?: number;
  /** How many times in a row the person was shown a card, or was asked and said no. */
  asked: number;
  missing: string[];
  chatId?: string;
  /** What it reads, and the rows under Scheduled task access that decide whether a scheduled refresh may. */
  needs?: { label: string; rows: string[] }[];
}

type Failure = "invalid" | "stale" | "unavailable" | "denied";
/** `status` is for the assistant and picks the HTTP code. The message is safe to show. */
export class AppError extends Error {
  constructor(readonly status: Failure, message: string) { super(message); }
}

const FAILS = 3, FAILS_WITHIN_MS = 10 * 60_000;
const failures = new Map<string, number[]>();
/** One press after the other, also from two devices. */
export const inTurn = createKeyedLock();

/** An app whose tile was removed is gone too. */
function prune(state: UserState) {
  const apps = state.hostedApps ??= {};
  for (const id of Object.keys(apps)) if (!state.tiles?.some(tile => tile.id === id)) { delete apps[id as TileId]; stopApp(id); failures.delete(id); }
  return apps;
}

export const listApps = (userId: string) => Object.entries(prune(user(userId))) as [TileId, HostedApp][];

export function readApp(userId: string, id: unknown): [TileId, HostedApp] {
  const found = listApps(userId).find(([own]) => own === id);
  if (!found) throw new AppError("unavailable", "That app no longer exists.");
  return found;
}

/** Settings can change at any time, so this is looked up whenever it is shown. */
export function offForTasks(userId: string, { refresh }: HostedApp): string[] {
  const state = user(userId);
  return [...new Set((refresh?.needs ?? []).flatMap(({ label, rows }) => rows.length && rows.every(row => canScheduleConnector(state, row)) ? [] : [label]))];
}

export function viewOf(userId: string, [id, app]: [TileId, HostedApp]): AppView {
  return {
    id, about: app.about, screen: app.screen, revision: readTile(user(userId), id).revision,
    versions: app.versions.map(({ at, words }) => ({ at, words })),
    ...(app.reads ? { refresh: { at: app.refresh?.at, missing: app.refresh?.missing ?? [], chatId: app.refresh?.chatId, off: offForTasks(userId, app) } } : {}),
    ...(app.error ? { error: app.error } : {}), ...(app.paused ? { paused: true } : {}),
  };
}

interface Checked { reads: boolean; data: unknown; screen: AppPart[]; tile: TileContent; log: string[] }

function checked({ reads, data, screen, tile, actions, log }: AppAnswer): Checked {
  if (!isRecord(data)) throw new AppFault("The app's data must be an object.", log);
  if (JSON.stringify(data).length > MAX_APP_DATA) throw new AppFault(`The app keeps more than ${MAX_APP_DATA / 1024} KB. Remove something first.`, log);
  try { return { reads: reads === true, data, screen: readScreen(screen, actions), tile: readTileFace(tile), log }; } catch (error) {
    throw new AppFault(error instanceof Error ? error.message : "The app's answer can't be shown.", log);
  }
}

const ask = (userId: string, id: string, code: string, data: unknown, step?: AppStep) => runApp(id, {
  code, ...(data === undefined ? {} : { data }), ...step,
  zone: new Intl.DateTimeFormat().resolvedOptions().timeZone, language: user(userId).settings.locale,
});
export const run = async (...step: Parameters<typeof ask>): Promise<Checked> => checked(await ask(...step));

/** What an app wants read now. Code can keep what it saw between two presses, so this starts a new VM, which has never had the app's data. */
export async function wantedBy(userId: string, id: string, code: string): Promise<AppReads> {
  stopApp(id);
  const { reads, log } = await ask(userId, id, code, undefined, { only: "reads" });
  try { return readWanted(reads); } catch (error) { throw new AppFault(error instanceof Error ? error.message : "`reads` failed.", log); }
}

/** An app that reads from connections can repeat words of a mail in its error. The assistant only gets its kind and its line. */
export const withoutWords = (error: string) =>
  `${/^[A-Z][A-Za-z]{0,30}(?=:)/.exec(error)?.[0] ?? "Error"}${/ \(line \d+\)$/.exec(error)?.[0] ?? ""}. Its message is left out, because it can have words from the person's accounts in it.`;

/** Shows what a run answered. A new revision tells every open window to look again. */
export function keep(userId: string, id: TileId, app: HostedApp, { reads, data, screen, tile, log }: Checked) {
  Object.assign(app, { data, screen, log });
  delete app.error;
  if (reads) app.reads = true; else delete app.reads;
  saveTile(userId, id, { by: "person", content: tile, plugin: "hosted-apps" });
}

/** Everything of an app that can have words from a conversation or a connection in it. */
const holds = ({ about, code, data, dataBefore, error, log }: Partial<HostedApp>) => [about, code, JSON.stringify([data, dataBefore]), error, ...log ?? []].join("\n");

/** Saves a tile with the privacy marks of a conversation. Marks from before stay for as long as the app holds what they are about. */
export function saveMarked(userId: string, id: TileId | undefined, app: Partial<HostedApp>, change: TileChange & { chat: Chat }) {
  const state = user(userId), before = id && state.tileEvidence?.[id], text = holds(app);
  const tile = saveTile(userId, id, { ...change, plugin: "hosted-apps", alsoHolds: text });
  const marks = state.tileEvidence?.[tile.id];
  if (!before || !marks || !app.refresh?.at) return tile;
  const old = copiedEvidence([{ text: `${text}\n${JSON.stringify([tile.title, tile.content])}`, ...before }]);
  marks.sources = [...new Set([...marks.sources, ...before.sources])];
  marks.metadata = [...new Set([...marks.metadata, ...before.metadata])];
  marks.tokens = [...new Set([...marks.tokens, ...old.tokens])];
  marks.incomplete ||= old.incomplete;
  save();
  return tile;
}

export function failed(id: TileId, app: HostedApp, error: unknown): never {
  if (!(error instanceof AppFault)) throw error;
  const now = Date.now(), recent = [...failures.get(id) ?? [], now].filter(at => now - at < FAILS_WITHIN_MS);
  failures.set(id, recent);
  app.error = error.message;
  app.log = error.log;
  if (recent.length >= FAILS) { app.paused = true; failures.delete(id); stopApp(id); }
  save();
  throw new AppError("invalid", error.message);
}

/** A press, or only a fresh look at the page when there is no action. */
export function pressApp(userId: string, id: string, press?: Pick<AppStep, "action" | "input">): Promise<AppView> {
  return inTurn(id, async () => {
    const [own, app] = readApp(userId, id);
    if (app.paused) {
      if (!press) return viewOf(userId, [own, app]);
      throw new AppError("denied", "This app is paused.");
    }
    const answer = await run(userId, own, app.code, app.data, press).catch((error: unknown) => failed(own, app, error));
    // It may have been removed while it ran.
    readApp(userId, id);
    const same = isDeepStrictEqual([answer.data, answer.screen, answer.tile], [app.data, app.screen, readTile(user(userId), own).content]);
    if (!same || app.error) keep(userId, own, app, answer);
    return viewOf(userId, [own, app]);
  });
}

export interface AppDraft {
  id?: string;
  title?: string;
  about?: string;
  /** What is different in this version. */
  words: string;
  code: string;
  /** Presses, and made-up results of its `reads`, to try before it is kept. */
  tries?: AppStep[];
  /** The names of the tools that an app can read with, and how the assistant knows them. */
  tools?: ReadonlySet<string>;
  size: TileSize;
  chat: Chat;
}

/** Runs new code on its own sample data, and then on what the person already has. Only code that got through both is kept. */
export function saveApp(userId: string, draft: AppDraft): Promise<{ id: TileId; tried: Checked[] }> {
  const { code, chat, size } = draft;
  const key = draft.id ?? `new:${chat.id}`;
  return inTurn(key, async () => {
    const before = draft.id === undefined ? undefined : readApp(userId, draft.id);
    const about = (draft.about ?? before?.[1].about ?? "").trim().slice(0, MAX_APP_ABOUT), title = draft.title?.trim();
    if (!before && (!title || !about)) throw new AppError("invalid", "A new app needs a title, and what it should do.");
    if (!before && listApps(userId).length >= MAX_APPS) throw new AppError("invalid", `There can be up to ${MAX_APPS} apps. Remove one first.`);
    if (!code.trim() || code.length > MAX_APP_CODE) throw new AppError("invalid", `The code must have between 1 and ${MAX_APP_CODE} characters.`);
    const tried: Checked[] = [];
    let now: Checked, wanted: AppReads = {};
    try {
      tried.push(await run(userId, key, code, undefined));
      for (const step of draft.tries ?? []) tried.push(await run(userId, key, code, tried.at(-1)?.data, step));
      now = before ? await run(userId, key, code, before[1].data).catch((error: unknown) => {
        if (error instanceof AppFault) throw new AppFault(`It works with its sample data, but not with what the person already has in the app, which was saved by the version before: ${before[1].refresh?.at ? withoutWords(error.message) : error.message}`, before[1].refresh?.at ? [] : error.log);
        throw error;
      }) : await run(userId, key, code, undefined);
      if (now.reads) wanted = await wantedBy(userId, key, code);
      for (const [at, { screen, tile }] of [...tried, now].entries()) {
        try { refuseBroken([screen, tile]); } catch (error) {
          throw new AppFault(`${error instanceof Error ? error.message : ""}${at && at < tried.length ? ` It is there after try ${at}.` : ""}`);
        }
      }
    } catch (error) {
      if (!(error instanceof AppFault)) throw error;
      const step = tried.length && tried.length <= (draft.tries?.length ?? 0) ? ` It happened in try ${tried.length}.` : "";
      throw new AppError("invalid", `${error.message}${step}${error.log.length ? ` It logged: ${error.log.join(" | ").slice(0, 1_000)}` : ""}`);
    } finally {
      if (!before) stopApp(key);
    }
    for (const [name, { tool }] of Object.entries(wanted)) if (!draft.tools?.has(tool)) {
      throw new AppError("invalid", `\`reads.${name}\` names ${tool.slice(0, 80)}, and an app can't read with that. ${draft.tools?.size ? `These work now: ${[...draft.tools].join(", ")}.` : "Nothing is connected that an app can read from."}`);
    }
    if (now.reads && !draft.tries?.some(({ results }) => results)) throw new AppError("invalid", "Add a step with made-up `results` to `try`, in the format that the tools answer with.");
    const version = { at: Date.now(), words: draft.words.trim().slice(0, 300) || about.slice(0, 300), code };
    if (before) readApp(userId, before[0]);
    const old = before?.[1];
    const app: HostedApp = {
      about, code, data: now.data, screen: now.screen, log: now.log,
      versions: [version, ...old?.versions ?? []].slice(0, MAX_APP_VERSIONS), ...(old ? { dataBefore: old.data } : {}),
      ...(now.reads ? { reads: true } : {}),
      // A new version may ask for something else, so it refreshes when it is opened. What an earlier one got is still there.
      ...(old?.refresh?.at ? { refresh: { at: old.refresh.at, asked: 0, missing: [] } } : {}),
    };
    const tile = saveMarked(userId, before?.[0], app, { by: "assistant", ...(title ? { title } : {}), content: now.tile, chat });
    prune(user(userId))[tile.id] = app;
    failures.delete(tile.id);
    save();
    if (!before) placeTile(userId, tile.id, size);
    return { id: tile.id, tried };
  });
}

/** Returns to an earlier version. It becomes the newest one, so nothing is lost by going back. */
export function goBack(userId: string, id: string, at: number): Promise<AppView> {
  return inTurn(id, async () => {
    const [own, app] = readApp(userId, id), version = app.versions.find(item => item.at === at);
    if (!version) throw new AppError("unavailable", "That version is no longer kept.");
    const answer = await run(userId, own, version.code, app.data).catch((error: unknown) => {
      // An older version may not understand what a newer one saved. The data from before the change is still there.
      if (error instanceof AppFault && app.dataBefore !== undefined) return run(userId, own, version.code, app.dataBefore);
      throw error;
    }).catch((error: unknown) => { throw error instanceof AppFault ? new AppError("invalid", error.message) : error; });
    readApp(userId, id);
    app.dataBefore = app.data;
    app.code = version.code;
    app.versions = [{ ...version, at: Date.now() }, ...app.versions.filter(item => item !== version)];
    delete app.paused;
    if (app.refresh) app.refresh = { at: app.refresh.at, asked: 0, missing: [] };
    failures.delete(own);
    keep(userId, own, app, answer);
    return viewOf(userId, [own, app]);
  });
}

export function pauseApp(userId: string, id: string, paused: boolean): AppView {
  const [own, app] = readApp(userId, id);
  if (paused) { app.paused = true; stopApp(own); } else delete app.paused;
  failures.delete(own);
  // Saving the tile as it is tells the other windows.
  saveTile(userId, own, { by: "person", plugin: "hosted-apps" });
  return viewOf(userId, [own, app]);
}
