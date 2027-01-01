// The assistant's tools for apps that people ask for. It writes the code, and the app runs it in its own VM.
// The code reaches nothing but its own data, so saving it asks nothing. What it wants read from a connection is asked for
// when it refreshes (refresh.ts). What the person entered and what was read stay out of the answers.
import { arr, int, map, obj, oneOf, opt, str, unknown } from "@earendil-works/pi-schema";
import { TILE_SIZES, tileToMarkdown, validateRefresh } from "@unswitch/cards/tiles";
import { type AppPart } from "./types.ts";
import { hasActiveExtension } from "../../server/core/plugins.ts";
import type { ToolContext, ToolOutcome, ToolSpec } from "../../server/core/tools.ts";
import { translator } from "../../shared/messages.ts";
import { refreshSpec } from "../../shared/tiles.ts";
import type { ScheduleSpec } from "../../shared/types.ts";
import { describeSchedule } from "../../server/schedules/cron.ts";
import { copiedEvidence } from "../../server/disclosure/model-transfer.ts";
import { findChat, user } from "../../server/store/db.ts";
import { readTile, tileEvidence, TileError } from "../../server/tiles/store.ts";
import { GUIDE } from "./guide.ts";
import { readingTools } from "./reads.ts";
import { AppError, listApps, readApp, saveApp, withoutWords } from "./store.ts";
import { MIN_MINUTES, scheduleApp, taskOf } from "./schedule.ts";
import { AppsUnavailable } from "./vm.ts";

const failed = (status: string, message: string): ToolOutcome => ({ isError: true, summary: message.slice(0, 200), text: `Status: ${status}. ${message}` });

async function outcome(ctx: ToolContext, work: () => ToolOutcome | Promise<ToolOutcome>): Promise<ToolOutcome> {
  if (ctx.scheduled || ctx.liveDelegation || !hasActiveExtension(ctx.userId, "hosted-apps")) return failed("unavailable", "Apps can only be made in a conversation with the person, while the experiment is on.");
  try { return await work(); } catch (error) {
    if (error instanceof AppError || error instanceof TileError) return failed(error.status, error.message);
    if (error instanceof AppsUnavailable) return failed("unavailable", `${error.message} Tell the person. Changing the code won't help.`);
    throw error;
  }
}

/** When an app refreshes, as the assistant wrote it. Null turns it off. */
function timesIn(args: Record<string, unknown>): ScheduleSpec | null {
  if (args.every !== "minutes") return refreshSpec(validateRefresh("list", args));
  const { minutes } = args;
  if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < MIN_MINUTES || minutes > 1_440) throw new Error(`\`minutes\` is a whole number from ${MIN_MINUTES} to 1440.`);
  return { kind: "interval", intervalMinutes: minutes };
}

/** A screen in short, so the assistant sees what a try led to. */
function sketch(parts: readonly AppPart[], deep = 0): string {
  const pad = "  ".repeat(deep);
  return parts.map(part => {
    switch (part.type) {
      case "text": return `${pad}text: ${part.text}`;
      case "show": return `${pad}${part.content.type}: ${tileToMarkdown(part.content).replace(/\n+/g, " / ")}`;
      case "table": return `${pad}table: ${[part.columns, ...part.rows.slice(0, 5)].map(row => row.join(" | ")).join(" / ")}`;
      case "button": return `${pad}[${part.label}]`;
      case "form": return `${pad}form: ${part.fields.map(field => `${field.label}=${field.value ?? ""}`).join(", ")} [${part.submit}]`;
      case "row": return `${pad}row:\n${sketch(part.parts, deep + 1)}`;
      case "section": return `${pad}section ${part.title}:\n${sketch(part.parts, deep + 1)}`;
      case "tabs": return part.tabs.map(tab => `${pad}tab ${tab.label}:\n${sketch(tab.parts, deep + 1)}`).join("\n");
    }
  }).join("\n").slice(0, 3_000);
}

export function buildAppTools(): ToolSpec[] {
  return [
    {
      name: "app_read",
      label: "Read apps",
      app: "tiles",
      live: true,
      readsPrivateData: true,
      readsUntrustedExternal: false,
      sources: () => ["tiles"],
      description: "How to make a small app for the person, such as a habit tracker, a calculator, a game or a list with rules of its own, and the apps they have. " +
        "Call it before app_save. With app_id it gives the code of one app, and its last error. An app works with what the person enters in it, and it can refresh data from their connections, such as Garmin, a calendar or mail, with the reading tools you have. It can't change or send anything there, and it has no internet, files or notifications.",
      parameters: obj({ app_id: opt(str({ description: "The app's ID, which is its tile's ID." })) }),
      running: () => "Looking at your apps",
      run: (args, ctx) => outcome(ctx, () => {
        const state = user(ctx.userId);
        const shown = args.app_id === undefined ? listApps(ctx.userId) : [readApp(ctx.userId, args.app_id)];
        const parts = shown.map(([id, app]) => {
          const tile = readTile(state, id);
          const lines = [`- ${id}: ${tile.title}${app.paused ? " (paused)" : ""}. ${app.about}`];
          const task = taskOf(state, id);
          lines.push(`  Refreshes by itself: ${task?.enabled ? describeSchedule(task.schedule) : "no"}.`);
          if (args.app_id !== undefined) {
            if (app.error) lines.push(`Last error: ${app.refresh ? withoutWords(app.error) : app.error}`);
            lines.push(`Versions, newest first: ${app.versions.map(({ words }) => words).join("; ")}`, `Code:\n${app.code}`);
          }
          return { text: lines.join("\n"), ...tileEvidence(state, tile) };
        });
        return {
          copiedEvidence: copiedEvidence(parts), paged: true,
          text: `${GUIDE}\n\nThe person's apps:\n${parts.map(part => part.text).join("\n") || "None yet."}`,
          summary: args.app_id !== undefined && shown[0] ? `Read ${readTile(state, shown[0][0]).title}` : `Found ${shown.length} apps`,
        };
      }),
    },
    {
      name: "app_save",
      label: "Build an app",
      app: "tiles",
      live: true,
      readsPrivateData: false,
      readsUntrustedExternal: false,
      description: "Make an app, or a new version of one. Read app_read first: it says how the code is written. The code is run on its sample data, with the steps in `try`, before it is kept. " +
        "If it fails, nothing changes and the answer says why: put it right and save again. A new app goes on Start by itself.",
      parameters: obj({
        app_id: opt(str({ description: "Leave out to make a new app." })),
        title: opt(str({ description: "A short name. Needed for a new app." })),
        about: opt(str({ description: "What it should do, complete, in the person's words. Needed for a new app. Give it again when that changes." })),
        change: str({ description: "What is new in this version, in a few words for the person." }),
        code: str({ description: "The whole app, never a part of it." }),
        try: opt(arr(obj({
          action: opt(str({ description: "An action to press." })), input: opt(map(unknown())),
          results: opt(map(unknown(), { description: "For an app with `reads`, instead of an action: what `receive` gets. Use the format that the tools really answer with, but made-up values." })),
          failed: opt(arr(str(), { description: "Beside `results`: the names that could not be read." })),
        }), { description: "Steps to try one after the other. Cover every action once, and name the ids that the steps before have made." })),
        size: opt(oneOf(TILE_SIZES, { description: "The size of a new app's tile on Start." })),
      }),
      running: args => `Building ${typeof args?.title === "string" && args.title ? `“${args.title.slice(0, 40)}”` : "an app"}`,
      run: (args, ctx) => outcome(ctx, async () => {
        const chat = findChat(user(ctx.userId), ctx.chatId);
        if (!chat) return failed("unavailable", "This conversation no longer exists.");
        const { id, tried } = await saveApp(ctx.userId, {
          ...(args.app_id === undefined ? {} : { id: args.app_id }), title: args.title, about: args.about,
          words: args.change, code: args.code, tries: args.try?.slice(0, 20), tools: new Set((await readingTools(ctx.userId, chat)).map(({ name }) => name)), size: args.size ?? "medium", chat,
        });
        const { title } = readTile(user(ctx.userId), id), [, app] = readApp(ctx.userId, id);
        const times = taskOf(user(ctx.userId), id)?.enabled ? " Its schedule goes on as it was." : " It has no schedule: if its tile should stay live by itself, call app_schedule now.";
        return {
          tileId: id, confirmedAction: true, summary: `${args.app_id === undefined ? "Made" : "Changed"} ${title}`,
          text: [`Status: ok. ${title} is saved as ${id} and the person can open it.${app.reads ? " It refreshes when they open it, and may first ask them for permission there. It has no real data until then." : ""}${times}`, "What it shows with its sample data:", ...tried.map((step, index) => `${index ? `After try ${index}` : "At first"}:\n${sketch(step.screen)}`)].join("\n").slice(0, 12_000),
        };
      }),
    },
    {
      name: "app_schedule",
      label: "Keep an app up to date",
      app: "tiles",
      live: true,
      readsPrivateData: false,
      readsUntrustedExternal: false,
      description: "Set when an app refreshes by itself, so that its tile on Start stays live. Unswitch runs the app's own reads at those times, without a model and also in the background. It then shows under Scheduled tasks. " +
        "The person agrees to the times on a card. Use this and not schedules_create for an app.",
      parameters: obj({
        app_id: str(),
        every: oneOf(["manual", "minutes", "hourly", "daily", "weekdays", "weekly"], { description: "manual turns it off." }),
        minutes: opt(int({ description: `For minutes: ${MIN_MINUTES} to 1440.` })),
        at: opt(str({ description: "For daily, weekdays and weekly: the local time, such as 07:00." })),
        on: opt(int({ description: "For weekly: the weekday, from 0 for Sunday to 6." })),
      }),
      running: () => "Setting when the app refreshes",
      review: (args, ctx) => {
        const state = user(ctx.userId), t = translator(state.settings.locale);
        let times: ScheduleSpec | null, title: string, reads: boolean;
        try {
          times = timesIn(args);
          const [id, app] = readApp(ctx.userId, args.app_id);
          title = readTile(state, id).title;
          reads = app.reads === true;
        } catch (error) { return { outcome: "refuse", reason: error instanceof Error ? error.message : "Check the times.", retryable: true }; }
        return { outcome: "ask", request: {
          kind: "write", app: "schedules", noAlways: true, oneTimeReason: "schedule-mutation",
          title: t(times ? "tile.schedule" : "tile.schedule.stop", { title }),
          fields: times ? [{ label: t("schedule.schedule"), value: describeSchedule(times, state.settings.locale), source: "server" }] : [],
          ...(times ? { body: t(reads ? "tile.schedule.reads" : "tile.schedule.draws") } : {}),
        } };
      },
      run: (args, ctx) => outcome(ctx, async () => {
        const times = timesIn(args), off = await scheduleApp(ctx.userId, args.app_id, times), { title } = readTile(user(ctx.userId), args.app_id);
        return {
          tileId: readApp(ctx.userId, args.app_id)[0], confirmedAction: true, summary: times ? `Scheduled ${title}` : `${title} no longer refreshes by itself`,
          text: times ? `Status: ok. ${title} refreshes by itself: ${describeSchedule(times)}.${off.length ? ` But ${off.join(", ")} can't be read then, because it is turned off for scheduled tasks. Tell the person to turn it on under Connections, in Scheduled task access. Until then it refreshes only while they use the app.`
            : " If a connection still needs a permission for scheduled tasks, the first run stops and the person can give it there."}` : `Status: ok. ${title} only refreshes while the person uses it.`,
        };
      }),
    },
  ];
}
