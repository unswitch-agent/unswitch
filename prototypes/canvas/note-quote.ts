// How a calculator result would reach a note. This wraps the existing notes_write tool and keeps its name,
// policy, permission and card. It adds one thing to what the approval is tied to: the calculator's revision.
import type { ToolContext, ToolSpec } from "../../server/core/tools.ts";
import { evaluate, money, type ControlValues, type Recipe } from "./recipe.ts";

export interface CalculatorState { recipe: Recipe; values: ControlValues; revision: number }

/** The runtime writes the text from the saved value, so the model never retypes the number. */
export function quoteText({ recipe, values }: CalculatorState, output: string, locale?: string): string {
  const total = evaluate(recipe, values).outputs[output];
  if (!total) throw new Error(`There is no result called ${output}.`);
  return `Venue total: ${money(total.amountMinor, total.currency, locale)}`;
}

const noteTarget = (ctx: ToolContext): ToolContext => {
  if (ctx.reviewedTarget === undefined) return ctx;
  const { note } = JSON.parse(ctx.reviewedTarget) as { note: string };
  // The context reads some fields live, so keep its getters.
  return Object.defineProperties({} as ToolContext, { ...Object.getOwnPropertyDescriptors(ctx), reviewedTarget: { value: note, enumerable: true } });
};

export function noteQuote(notesWrite: ToolSpec, calculator: () => CalculatorState | undefined): ToolSpec {
  const { targetIdentity, review } = notesWrite;
  if (!targetIdentity || !review) throw new Error("notes_write must identify its target and be reviewed.");
  return {
    ...notesWrite,
    targetIdentity: async (args, ctx) =>
      JSON.stringify({ calculator: calculator()?.revision ?? null, note: await targetIdentity(args, ctx) }),
    review: (args, ctx) => review(args, noteTarget(ctx)),
    run: (args, ctx, signal) => notesWrite.run(args, noteTarget(ctx), signal),
  };
}
