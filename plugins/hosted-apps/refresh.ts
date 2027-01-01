// Gets an app new data from the person's connections. Unswitch reads it in a conversation of the app's own, with the
// assistant's tools, so the same permissions apply, the same cards ask, and each step can be looked up afterwards.
import { message } from "../../shared/messages.ts";
import type { TileId } from "../../shared/tiles.ts";
import type { Chat } from "../../shared/types.ts";
import { hasActiveExtension } from "../../server/core/plugins.ts";
import { isRunning, type RunCompletedInfo, runWithoutModel } from "../../server/engine/run.ts";
import type { RunSession } from "../../server/engine/session.ts";
import type { ToolSpec } from "../../server/core/tools.ts";
import { scheduledScopes } from "../../server/schedules/connectors.ts";
import { emit, findChat, newId, saveSoon, user } from "../../server/store/db.ts";
import { readTile, saveTile } from "../../server/tiles/store.ts";
import { chatForTile } from "../../server/tiles/update.ts";
import { scrubLogMessage } from "../../server/store/private.ts";
import { type AppReads, plainResult, readingTools } from "./reads.ts";
import { AppError, failed, type HostedApp, inTurn, keep, offForTasks, pressApp, readApp, run, saveMarked, viewOf, wantedBy } from "./store.ts";
import type { AppView } from "./types.ts";

const REFRESH_EVERY_MS = 60 * 60_000;
/** All results go to the app in one message. */
const MAX_RESULT = 250_000;

/** An open page refreshes by itself, but it doesn't bring up the same card again and again. */
const due = ({ refresh }: HostedApp) => refresh?.tried === undefined || refresh.asked < 2 && Date.now() - refresh.tried >= REFRESH_EVERY_MS;

/** The app's own conversation. "Ask once per chat" therefore means once per app. Steps of the refresh before go, unless the person wrote something there. */
function chatFor(userId: string, id: TileId): Chat {
  const state = user(userId), tile = readTile(state, id);
  const kept = tile.updateChatId ? findChat(state, tile.updateChatId) : undefined;
  if (!kept) {
    const chat = chatForTile(userId, tile, { private: true, untrusted: true });
    saveTile(userId, id, { by: "person", plugin: "hosted-apps", updateChatId: chat.id });
    return chat;
  }
  const list = state.messages[kept.id] ?? [];
  if (!list.some(({ role }) => role === "user")) {
    for (const old of list.splice(0)) emit(userId, { type: "message.removed", chatId: kept.id, messageId: old.id });
    saveSoon();
  }
  return kept;
}

/** Starts a refresh and returns at once, because the person may have to answer something first. The page follows the conversation and the tile. */
export function refreshApp(userId: string, id: string, byItself = false): Promise<AppView> {
  return inTurn(id, async () => {
    const [own, app] = readApp(userId, id), chatId = readTile(user(userId), own).updateChatId;
    if (!app.reads || byItself && (app.paused || !due(app)) || chatId && isRunning(chatId)) return viewOf(userId, [own, app]);
    if (app.paused) throw new AppError("denied", "This app is paused.");
    // Asked for now, because the days it names may have changed.
    const reads = await wantedBy(userId, own, app.code).catch((error: unknown) => failed(own, app, error));
    const specs = await readingTools(userId, chatId ? findChat(user(userId), chatId) : undefined);
    readApp(userId, id);
    learn(userId, app, reads, specs);
    app.refresh = { asked: 0, missing: [], ...app.refresh, tried: Date.now() };
    void fetchInto(userId, own, app, reads, specs, { chat: chatFor(userId, own) }).catch((error: unknown) => console.warn("[apps] A refresh failed:", scrubLogMessage(error)));
    return viewOf(userId, [own, app]);
  });
}

/** Notes what the app reads now, for the line that says what its schedule can't read. */
function learn(userId: string, app: HostedApp, reads: AppReads, specs: readonly ToolSpec[]) {
  const needs = Object.values(reads).flatMap(({ tool, args }) => {
    const spec = specs.find(({ name }) => name === tool);
    return spec ? [{ label: spec.label, rows: scheduledScopes(spec, args) }] : [];
  });
  app.refresh = { asked: 0, missing: [], ...app.refresh, needs };
  return offForTasks(userId, app);
}

/** What of an app is turned off for scheduled tasks. */
export function blockedFor(userId: string, id: TileId): Promise<string[]> {
  return inTurn(id, async () => {
    const [, app] = readApp(userId, id);
    if (!app.reads) return [];
    const reads = await wantedBy(userId, id, app.code).catch((error: unknown) => failed(id, app, error));
    return learn(userId, app, reads, await readingTools(userId));
  });
}

interface Fetch { chat: Chat; unattended?: boolean; /** Set for the app's schedule, which has permissions of its own. It says whether the run may go on. */ byTask?: () => boolean }

async function fetchInto(userId: string, id: TileId, app: HostedApp, reads: AppReads, specs: ToolSpec[], { chat, unattended, byTask }: Fetch): Promise<RunSession | undefined> {
  const version = app.versions[0];
  const results: Record<string, unknown> = {};
  // One after the other, so that one answer from the person covers the rest.
  const session = await runWithoutModel(userId, chat, { name: readTile(user(userId), id).title, specs, unattended, work: async session => {
    for (const [name, { tool, args }] of Object.entries(reads)) {
      if (byTask && !byTask()) return session.stop();
      const { isError, text } = await session.callTool(newId("call"), tool, args, session.stopSignal);
      if (!isError && text.length <= MAX_RESULT) results[name] = plainResult(text);
    }
  } });
  const replaced = await inTurn(id, async () => {
    // It may have been removed, changed or paused while the person was deciding.
    const now = user(userId).hostedApps?.[id];
    if (!now || now.paused || !hasActiveExtension(userId, "hosted-apps")) return false;
    if (now !== app || app.versions[0] !== version) return true;
    const got = session && !session.stopped ? results : {}, without = Object.keys(reads).filter(name => !Object.hasOwn(got, name));
    const some = Object.keys(got).length > 0;
    const label = (name: string) => specs.find(spec => spec.name === reads[name]?.tool)?.label ?? name;
    const asked = session?.asked ? without.length ? 2 : (app.refresh?.asked ?? 0) + 1 : session?.stopped ? 2 : 0;
    app.refresh = { asked: 0, ...app.refresh, chatId: chat.id, missing: [...new Set(without.map(label))] };
    // An open page still tries what the schedule may not read, and asks there.
    if (!byTask) app.refresh.asked = asked;
    else if (some && !without.length) app.refresh.tried = Date.now();
    try {
      if (some) {
        const answer = await run(userId, id, app.code, app.data, { results: got, failed: without }).catch((error: unknown) => failed(id, app, error));
        readApp(userId, id);
        app.refresh.at = Date.now();
        keep(userId, id, app, answer);
      }
    } catch (error) {
      // What went wrong in the app itself is on its page now.
      if (!(error instanceof AppError)) app.refresh.missing = [...new Set(Object.keys(reads).map(label))];
    }
    if (user(userId).hostedApps?.[id] !== app) return false;
    // An error can have words of the results in it too, so the marks are kept either way. The new revision tells every window.
    saveMarked(userId, id, app, { by: "person", chat });
    return false;
  });
  // The version that is in use now asked for its own data while this was going on.
  if (replaced && !byTask) await refreshApp(userId, id, true);
  return session;
}

/** The app's scheduled task: what it reads, or only the new day for an app that reads nothing. No model takes part. */
export async function refreshByTask(userId: string, id: TileId, chat: Chat, { unattended, current }: { unattended: boolean; current: () => boolean }): Promise<Pick<RunCompletedInfo, "status" | "error" | "stoppedFor">> {
  const stopped = { status: "stopped" } as const;
  if (!current()) return stopped;
  const [, app] = readApp(userId, id);
  let session: RunSession | undefined;
  try {
    const wanted = await inTurn(id, async () => {
      if (!app.reads) return undefined;
      const reads = await wantedBy(userId, id, app.code).catch((error: unknown) => failed(id, app, error));
      const specs = await readingTools(userId, chat);
      learn(userId, app, reads, specs);
      return { reads, specs };
    });
    // Starting a VM can take a while.
    if (!current()) return stopped;
    session = wanted ? await fetchInto(userId, id, app, wanted.reads, wanted.specs, { chat, unattended, byTask: current })
      : await runWithoutModel(userId, chat, { name: readTile(user(userId), id).title, specs: [], unattended, work: async session => session.textDelta(message(user(userId).settings.locale, "tile.refreshed")) });
    if (!wanted && current()) await pressApp(userId, id);
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
  }
  if (session?.stoppedFor) return { status: "stopped", stoppedFor: session.stoppedFor };
  if (session?.stopped) return stopped;
  // Its own words can come from an account, and the list of tasks is no place for them.
  return app.error || !session ? { status: "error", error: "The app could not be refreshed. Open it to see why." } : { status: "done" };
}
