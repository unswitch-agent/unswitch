// Checks what an app answered before any of it is kept or drawn.
import { validateTile, type TileContent } from "@unswitch/cards/tiles";
import { z } from "zod";
import { type AppPart, MAX_APP_SCREEN } from "./types.ts";

const words = (max: number) => z.union([z.string(), z.number().transform(String)]).pipe(z.string().max(max));
const action = z.string().min(1).max(60);
const input = z.record(z.string(), z.unknown());

const tile = z.unknown().transform((value, ctx): TileContent => {
  try { return validateTile(value); } catch (error) {
    ctx.addIssue({ code: "custom", message: error instanceof Error ? error.message : "That does not fit a tile." });
    return z.NEVER;
  }
});

const field = z.strictObject({
  name: z.string().regex(/^[A-Za-z]\w{0,39}$/), label: words(120),
  kind: z.enum(["text", "long", "number", "date", "time", "choice", "switch", "slider"]),
  value: z.union([z.string().max(10_000), z.number(), z.boolean()]).nullish().transform(value => value ?? undefined),
  options: z.array(z.union([
    z.string().max(200).transform(value => ({ value, label: value })),
    z.strictObject({ value: words(200), label: words(200) }),
  ])).max(200).optional(),
  min: z.number().optional(), max: z.number().optional(), step: z.number().positive().optional(), required: z.boolean().optional(),
}).refine(({ kind, options }) => kind !== "choice" || !!options?.length, "A choice needs options.");

const look = z.enum(["title", "muted", "good", "warning"]);

function partAt(depth: number): z.ZodType<AppPart> {
  const inside = depth ? z.array(z.lazy(() => partAt(depth - 1))).max(100) : z.array(z.never()).max(0, "Parts are nested too deeply.");
  return z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("text"), text: words(10_000), look: look.optional() }),
    z.strictObject({ type: z.literal("show"), content: tile, check: action.optional(), pick: action.optional() })
      .refine(({ check, content }) => !check || ["list", "tasks"].includes(content.type), "Only a list or tasks can have `check`.")
      .refine(({ pick, content }) => !pick || ["tasks", "calendar", "inbox"].includes(content.type), "Only tasks, a calendar or an inbox can have `pick`."),
    z.strictObject({ type: z.literal("table"), columns: z.array(words(120)).min(1).max(12), rows: z.array(z.array(words(500)).max(12)).max(500) }),
    z.strictObject({ type: z.literal("button"), label: words(80), do: action, input: input.optional(), look: z.enum(["main", "danger"]).optional(), ask: words(300).optional() }),
    z.strictObject({ type: z.literal("form"), do: action, submit: words(80), fields: z.array(field).min(1).max(20), input: input.optional() }),
    z.strictObject({ type: z.literal("row"), parts: inside }),
    z.strictObject({ type: z.literal("section"), title: words(120), parts: inside }),
    z.strictObject({ type: z.literal("tabs"), tabs: z.array(z.strictObject({ label: words(60), parts: inside })).min(1).max(8) }),
  ]) as z.ZodType<AppPart>;
}
const screen = z.array(partAt(4)).max(100);

/** Every action a screen names. */
export function actionsIn(parts: readonly AppPart[]): string[] {
  return parts.flatMap((part): (string | undefined)[] => {
    switch (part.type) {
      case "button": case "form": return [part.do];
      case "show": return [part.check, part.pick];
      case "row": case "section": return actionsIn(part.parts);
      case "tabs": return part.tabs.flatMap(tab => actionsIn(tab.parts));
      default: return [];
    }
  }).filter(name => name !== undefined);
}

/** Says where it is wrong, in words the assistant can use to put it right. */
function check<T>(schema: z.ZodType<T>, value: unknown, name: string): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const problems = result.error.issues.slice(0, 4).map(({ path, message }) => `${[name, ...path].join(".")}: ${message}`);
  throw new Error(`The app's ${name} can't be shown. ${problems.join(" ")}`.slice(0, 1_500));
}

export function readScreen(value: unknown, actions: readonly string[]): AppPart[] {
  if ((JSON.stringify(value) ?? "").length > MAX_APP_SCREEN) throw new Error("The app's screen is too large. Show less at once.");
  const parts = check(screen, value, "screen");
  const missing = actionsIn(parts).find(name => !actions.includes(name));
  if (missing) throw new Error(`The screen uses the action "${missing}", and \`on\` has no such action.`);
  return parts;
}

/** Looks for what broken sums and dates leave in the text. New code with any of it is not kept. */
export function refuseBroken(shown: unknown) {
  const [found] = /Invalid Date|\bNaN\b|\[object Object\]/.exec(JSON.stringify(shown)) ?? [];
  if (found) throw new Error(`The app shows "${found}". Put right the date, number or object it comes from.`);
}

export const readTileFace = (value: unknown): TileContent => check(tile, value, "tile");
