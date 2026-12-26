// Keeps Calendar and Inbox up to date while the window is on screen, wherever the person is in the app. It only says that
// somebody is there and what they see. Which accounts are due then is for the app to know, for all windows together. See
// server/pages/pace.ts.
import { useEffect } from "react";
import { useLocation } from "react-router";
import type { AccountPage, SeenOn } from "@shared/pages";
import { useStartLayout } from "@/app/places";
import { useApp } from "@/lib/store";
import { useLookTurn, whileSeen } from "./livePages";
import { lookAtPage } from "./pageAccounts";

const EVERY = 60_000;
/** The tiles on Start that show something of each page. */
const TILES: Record<AccountPage, readonly string[]> = { calendar: ["tile_calendar", "brief"], inbox: ["tile_inbox"] };

export function KeepCurrent() {
  const { pathname } = useLocation();
  const { tiles } = useStartLayout().layout;
  const seenOn = (page: AccountPage): SeenOn => pathname === `/${page}` ? "page" : pathname === "/start" && tiles.some(({ name }) => TILES[page].includes(name)) ? "start" : "elsewhere";
  const calendar = useApp(s => s.pages.calendar.sources.length > 0) && seenOn("calendar");
  const inbox = useApp(s => s.pages.inbox.sources.length > 0) && seenOn("inbox");
  useEffect(() => whileSeen(() => {
    // A page keeps what it has when this fails, and says so itself when an account is the reason.
    if (calendar) void lookAtPage("calendar", { seen: calendar }).catch(() => undefined);
    if (inbox) void lookAtPage("inbox", { seen: inbox }).catch(() => undefined);
    useLookTurn.setState(({ turn }) => ({ turn: turn + 1 }));
  }, EVERY), [calendar, inbox]);
  return null;
}
