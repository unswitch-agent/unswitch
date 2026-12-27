// The assistant's one tool for Unswitch's own screens. It is only there while the person talks to it, because someone has to
// be looking. The window finds things by what the person called them and answers with a fixed word and the app's own names for
// the controls on the page, so nothing that anyone wrote is read here. The tools for mail, calendars and notes do that, with their own permission.
import { arr, bool, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { TILE_SIZES } from "@unswitch/cards/tiles";
import { MAX_STEPS, readScreenStep, SCREEN_ACTS, SCREEN_DOS, SCREEN_DRAFTS, SCREEN_PAGES, SCREEN_PLACES, SCREEN_REPEATS, SCREEN_SCROLLS, SCREEN_VIEWS, type ScreenAnswer, type ScreenStep } from "../../shared/screen.ts";
import { START_THEMES, THEME_COLORS } from "../../shared/types/settings.ts";
import type { ToolOutcome, ToolSpec } from "../core/tools.ts";
import { user } from "../store/db.ts";
import { describeSight } from "./sight.ts";
import { askWindow } from "./window.ts";

const MEANS: Record<ScreenAnswer, string> = {
  done: "It is on screen now. The person can see it, so say little or nothing about it.",
  asked: "The app is asking the person for their Yes and shows them exactly what it is about. It carries it out by itself if they agree. Don't ask again, and don't say it is done.",
  not_found: "Nothing on that page goes by that name. Look at the controls below for the one that does this, and use its exact name. When none does, do what they asked with your other tools, such as those for notes, mail or calendars. Ask what it is called only when it has to be something on this page.",
  several: "More than one thing matches. Say which row or group with in, or ask the person which one they mean.",
  not_here: "That can't be done on the page that is open. Go to the right page, or open the message or event first.",
  not_allowed: "The account or a setting doesn't allow that. Say so. The person can change it under Connections or Settings.",
  by_hand: "That is an approval, a permission, a password or a link out of the app. Only the person's own press on the screen counts there. Say so in a few words.",
  missing: "Something still has to be filled in, such as who it is for. It is open on screen, so ask for what is missing.",
  failed: "It didn't work. Say so in a few words.",
};

const failed = (text: string): ToolOutcome => ({ isError: true, summary: "Couldn't use the screen", text });

export function buildScreenTools(): ToolSpec[] {
  return [{
    name: "screen",
    label: "Use the screen",
    app: "tiles",
    live: true,
    readsPrivateData: false,
    readsUntrustedExternal: false,
    description: "Show and do things on Unswitch's own screens for the person who is talking to you, in place of their mouse. They see it happen. Give all steps of one request together, in order; it stops at the first that doesn't work. " +
      "The names of the app's own controls on the page come with a spoken message and with each answer. What people wrote, such as subjects and names, does not: name those things as the person did, and the window finds them. To know what a message or event says, use the mail or calendar tools. " +
      "press: use any control on the page by its name (what): a button, link, menu, filter, tab, switch or choice. in: the row or group it is in, when there are several. on: true or false for a switch, filter or choice, so it isn't turned the wrong way. After a menu opens, press what is in it. " +
      "fill: put text in a field, or choose from a list. enter: true to press Enter after it. " +
      "When a control on the page does what was asked, press it. Don't search for its name, and don't open another page or the chat instead. After not_found, try the control that fits from the list, not the chat. When none fits, use your other tools, as for a typed message. " +
      "go: open a page. chat only when they ask to see the conversation. open: a message, event, task, tile, tab, note, project or chat on the page, by name (what) or place (at: 1 is the first or newest, -1 the last). step: the next (1) or previous (-1) message, or days. tab: the next or previous tab. scroll. search: look for mail with certain words in it, before you open one of the results. Never for a filter such as unread. " +
      "look: theme, light or dark mode, accent color. tile: give a tile on Start a size or a place (off takes it off Start). To arrange all of Start, use tile_arrange. calendar: a view, or the day to show. " +
      "write: open a reply, a new mail or a new event with what you were given. Leave text out when the person wants to dictate it themselves: what they say next is then written down. reply and forward are for the open message. For to, a name is enough. repeat: how often an event repeats. " +
      "move: give an event another start. It keeps its length unless you give an end. act: archive, trash, read or unread for the open message; send, save or discard for what is being written; delete for the open event; undo, close, back. " +
      "Whatever changes an account waits for the person's own Yes, which the app asks for.",
    parameters: obj({
      steps: arr(obj({
        do: oneOf(SCREEN_DOS),
        page: opt(oneOf(SCREEN_PAGES)), what: opt(str()), at: opt(int()), in: opt(str({ description: "For press and fill: the row or group the control is in." })), on: opt(bool()), enter: opt(bool()), by: opt(int()), to: opt(str({ description: `For scroll: ${SCREEN_SCROLLS.join(", ")}. For write: who it goes to.` })),
        theme: opt(oneOf(START_THEMES)), mode: opt(oneOf(["light", "dark", "system"])), color: opt(oneOf(THEME_COLORS)),
        size: opt(oneOf(TILE_SIZES)), place: opt(str({ description: `For tile: ${SCREEN_PLACES.join(", ")}. For an event: where it is.` })), beside: opt(str()),
        view: opt(oneOf(SCREEN_VIEWS)), day: opt(str({ description: "Such as 2026-12-31." })),
        act: opt(oneOf(SCREEN_ACTS)),
        draft: opt(oneOf(SCREEN_DRAFTS)), subject: opt(str()), text: opt(str()), title: opt(str()),
        repeat: opt(oneOf(SCREEN_REPEATS)), start: opt(str({ description: "Such as 2026-12-31T15:00, where the person is, or only the day for a whole day." })), end: opt(str()),
      })),
    }),
    running: () => "Using the screen",
    run: async (args, ctx, signal) => {
      if (ctx.scheduled || ctx.liveDelegation) return failed("Status: unavailable. Nobody is at the screen.");
      const given: unknown = args.steps;
      if (!Array.isArray(given) || !given.length || given.length > MAX_STEPS) return failed(`Status: invalid. Give between 1 and ${MAX_STEPS} steps.`);
      const steps: ScreenStep[] = [];
      for (const [index, item] of given.entries()) {
        const step = readScreenStep(item);
        if (typeof step === "string") return failed(`Status: invalid. Step ${index + 1}: ${step}`);
        steps.push(step);
      }
      const reply = await askWindow(ctx.userId, ctx.chatId, steps, signal);
      if (!reply) return failed("Status: unavailable. Voice mode is no longer open in a window, so nothing changed that you can count on.");
      const ok = reply.answer === "done" || reply.answer === "asked";
      const where = describeSight(reply);
      const far = !ok && steps.length > 1 ? ` ${reply.done} of ${steps.length} steps worked before that.` : reply.answer === "asked" && reply.done < steps.length ? ` The steps after that were not carried out.` : "";
      return {
        ...(ok ? {} : { isError: true }), summary: ok ? "Used the screen" : "Couldn't use the screen",
        text: `Status: ${reply.answer}. ${MEANS[reply.answer]}${far}${where ? `\n${where}` : ""}`,
      };
    },
  }];
}

/** Adds it when the person spoke last. A typed message has no voice window that would carry it out. */
export function withScreen(userId: string, chatId: string | undefined, specs: ToolSpec[]): ToolSpec[] {
  const last = chatId ? user(userId).messages[chatId]?.findLast(message => message.role === "user") : undefined;
  return last?.viaVoice ? [...specs, ...buildScreenTools()] : specs;
}
