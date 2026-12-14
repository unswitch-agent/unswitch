import { randomBytes } from "node:crypto";
import type { ToolContext } from "../core/tools.ts";

// Keep exact long destinations in this run only. A reference is an input
// convenience, never a grant. The browser reviews the resolved URL in full.
const runs = new WeakMap<object, Map<string, string>>();

export function mailLinkWriter(ctx: ToolContext) {
  const run = ctx.runIdentity;
  if (!run || ctx.scheduled) return;
  return (href: string) => {
    if (href.length < 160 && !/[?&#](?:loginToken|token|signature|sig|code)=/i.test(href)) return;
    const links = runs.get(run) ?? new Map<string, string>();
    if (links.size >= 64) return;
    const ref = "@mail:" + randomBytes(6).toString("hex");
    if (links.has(ref)) return;
    links.set(ref, href);
    runs.set(run, links);
    return ref;
  };
}

export function resolveMailLink(ctx: ToolContext, ref: string) {
  return ctx.runIdentity && !ctx.scheduled ? runs.get(ctx.runIdentity)?.get(ref) : undefined;
}
