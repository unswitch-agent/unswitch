import { randomBytes } from "node:crypto";
import type { ToolContext } from "../core/tools.ts";
import { credentialFinding } from "../disclosure/precheck.ts";

// Keep exact long destinations in this run only. A reference is an input
// convenience, never a grant. The browser reviews the resolved URL in full.
const runs = new WeakMap<object, Map<string, string>>();
const byHref = new WeakMap<object, Map<string, string>>();
const MAX_MAIL_LINKS_PER_RUN = 256;

export function mailLinkWriter(ctx: ToolContext) {
  const run = ctx.runIdentity;
  if (!run || ctx.scheduled) return;
  return (href: string) => {
    if (
      href.length < 160 &&
      !/[?&#](?:loginToken|token|signature|sig|code)=/i.test(href) &&
      credentialFinding(href) !== "credential"
    ) {
      return;
    }
    const hrefMap = byHref.get(run) ?? new Map<string, string>();
    const existing = hrefMap.get(href);
    if (existing) return existing;
    const links = runs.get(run) ?? new Map<string, string>();
    if (links.size >= MAX_MAIL_LINKS_PER_RUN) return;
    const ref = "@mail:" + randomBytes(6).toString("hex");
    if (links.has(ref)) return;
    links.set(ref, href);
    hrefMap.set(href, ref);
    runs.set(run, links);
    byHref.set(run, hrefMap);
    return ref;
  };
}

export function resolveMailLink(ctx: ToolContext, ref: string) {
  return ctx.runIdentity && !ctx.scheduled ? runs.get(ctx.runIdentity)?.get(ref) : undefined;
}
