// Gets an app new data from the person's connections. Unswitch reads it in a conversation of the app's own, with the
// assistant's tools, so the same permissions apply, the same cards ask, and each step can be looked up afterwards.
import type { TileId } from "../../shared/tiles.ts";
import type { Chat } from "../../shared/types.ts";
import { hasActiveExtension } from "../../server/core/plugins.ts";
import { isRunning, runWithoutModel } from "../../server/engine/run.ts";
import { emit, findChat, newId, saveSoon, user } from "../../server/store/db.ts";
import { readTile, saveTile } from "../../server/tiles/store.ts";
import { chatForTile } from "../../server/tiles/update.ts";
import { scrubLogMessage } from "../../server/store/private.ts";
import { type AppReads, plainResult, readingTools } from "./reads.ts";
import { AppError, failed, type HostedApp, inTurn, keep, readApp, run, saveMarked, viewOf } from "./store.ts";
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
    const { reads = {} } = await run(userId, own, app.code, app.data).catch((error: unknown) => failed(own, app, error));
    const specs = await readingTools(userId, chatId ? findChat(user(userId), chatId) : undefined);
    readApp(userId, id);
    app.refresh = { asked: 0, missing: [], ...app.refresh, tried: Date.now() };
    void fetchInto(userId, own, app, reads, specs).catch((error: unknown) => console.warn("[apps] A refresh failed:", scrubLogMessage(error)));
    return viewOf(userId, [own, app]);
  });
}

async function fetchInto(userId: string, id: TileId, app: HostedApp, reads: AppReads, specs: Awaited<ReturnType<typeof readingTools>>) {
  const chat = chatFor(userId, id), version = app.versions[0];
  const results: Record<string, unknown> = {};
  // One after the other, so that one answer from the person covers the rest.
  const session = await runWithoutModel(userId, chat, { name: readTile(user(userId), id).title, specs, work: async session => {
    for (const [name, { tool, args }] of Object.entries(reads)) {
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
    const label = (name: string) => specs.find(spec => spec.name === reads[name]?.tool)?.label ?? name;
    const asked = session?.asked ? without.length ? 2 : (app.refresh?.asked ?? 0) + 1 : session?.stopped ? 2 : 0;
    app.refresh = { ...app.refresh, asked, missing: [...new Set(without.map(label))] };
    try {
      if (Object.keys(got).length) {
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
  if (replaced) await refreshApp(userId, id, true);
}
