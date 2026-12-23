// How a calculator result reaches a note. This wraps the existing notes_write tool and keeps its name, policy,
// permission and card. It adds one thing to what the approval is tied to: the calculator the text came from.
import type { ToolContext, ToolSpec } from "../core/tools.ts";

export interface NoteAppend {
  path: string;
  content: string;
  /** Read again after the person approves. A different answer stops the write. */
  source: () => string;
}

const noteTarget = (ctx: ToolContext): ToolContext => {
  if (ctx.reviewedTarget === undefined) return ctx;
  const { note } = JSON.parse(ctx.reviewedTarget) as { note: string };
  // The context reads some fields live, so keep its getters.
  return Object.defineProperties({} as ToolContext, { ...Object.getOwnPropertyDescriptors(ctx), reviewedTarget: { value: note, enumerable: true } });
};

export function noteAppendSpec(notesWrite: ToolSpec, source: () => string): ToolSpec {
  const { targetIdentity, review } = notesWrite;
  if (!targetIdentity || !review) throw new Error("notes_write must identify its target and be reviewed.");
  return {
    ...notesWrite,
    targetIdentity: async (args, ctx) => JSON.stringify({ source: source(), note: await targetIdentity(args, ctx) }),
    review: (args, ctx) => review(args, noteTarget(ctx)),
    run: (args, ctx, signal) => notesWrite.run(args, noteTarget(ctx), signal),
  };
}
