// Browser hooks that keep the pages of apps in step with the computer that runs them.
import { useCallback, useEffect, useRef, useState } from "react";
import type { SavedTile } from "@shared/tiles";
import { attempt, useApp } from "@/lib/store";
import { appsApi, type ListedApp } from "./api";
import type { AppInput, AppView } from "./types";

/** The tiles of all apps, and what the list says about each one. */
export function useAppList() {
  const tiles = useApp(s => s.tiles);
  const [apps, setApps] = useState<ListedApp[]>();
  const made = tiles.filter(tile => tile.plugin === "hosted-apps");
  const stamp = made.map(tile => `${tile.id}:${tile.revision}`).join();
  useEffect(() => { void attempt(appsApi.list).then(found => { if (found) setApps(found.apps); }); }, [stamp]);
  return { made, apps };
}

/** One app. It shows the last screen at once, then lets the app draw it again, because it may be another day. */
export function useAppView({ id, revision }: SavedTile) {
  const [view, setView] = useState<AppView>();
  const [gone, setGone] = useState(false);
  const [busy, setBusy] = useState(true);
  // An answer that arrives late never replaces a newer one.
  const newest = useRef(0);
  const show = useCallback((next: AppView | undefined) => { if (next && next.revision >= newest.current) { newest.current = next.revision; setView(next); } }, []);
  const read = useCallback(() => appsApi.read(id).then(show, () => setGone(true)), [id, show]);

  useEffect(() => {
    let here = true;
    // What went wrong is on the page after this, so it needs no message of its own.
    void read().then(() => appsApi.press(id)).then(show, () => read()).finally(() => { if (here) setBusy(false); });
    return () => { here = false; };
  }, [id, read, show]);
  // Another device pressed something, or the assistant saved a new version.
  useEffect(() => { if (revision > newest.current && newest.current) void read(); }, [revision, read]);

  // The computer decides whether it is time. What went wrong is in the conversation, and the button is there to try again.
  const reads = !!view?.refresh && !view.paused && !busy, version = view?.versions[0]?.at;
  useEffect(() => { if (reads) void appsApi.refresh(id, true).then(show, () => undefined); }, [id, reads, version, show]);

  const refresh = async () => { show(await attempt(() => appsApi.refresh(id))); };
  const press = async (action: string, input?: AppInput) => {
    setBusy(true);
    const next = await attempt(() => appsApi.press(id, action, input));
    if (next) show(next);
    else await read();
    setBusy(false);
  };
  return { view, show, gone, busy, press, refresh };
}
