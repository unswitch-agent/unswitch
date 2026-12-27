import type { DirectAuthorization } from "../../broker/direct-effect.ts";
import type { Review, ToolContext, ToolSpec } from "../../core/tools.ts";
import { isRecord } from "../../../shared/record.ts";
import { macCalendarAuthorization } from "./mac-calendar.ts";
import { calendarAuthorization } from "./caldav.ts";
import { dropboxAuthorization } from "./dropbox.ts";
import { mailAuthorization } from "./mail-authorization.ts";
import { isDirectMailApp } from "./mail-rules.ts";
import { checkedDirectConnection } from "./store.ts";

/** A reviewed tool can issue only its planned requests. Target resolution has
 * a separate, read-only lifetime and cannot borrow the final action grant. */
export function directAuthorization(spec: ToolSpec, args: unknown, context: ToolContext,
  lookup: boolean, effect: Review["directEffect"]): DirectAuthorization | undefined {
  const app = spec.app;
  if (!app || !isRecord(args) || (lookup ? !spec.targetReadsAccount : !effect)) return;
  const calendar = app === "caldav-calendar" || app === "icloud-calendar";
  if (!calendar && app !== "mac-calendar" && app !== "dropbox" && !isDirectMailApp(app)) return;
  // A disabled or read-only connection skips the preflight read for a change.
  // Its target resolver must not obtain even a discovery scope in that case.
  if (checkedDirectConnection(context.userId, app, lookup || effect !== "read").outcome === "refuse") return;
  const inputs = structuredClone(args);
  const approved = lookup ? "read" : effect === "share" ? "write" : effect;
  const plan = app === "mac-calendar"
    ? macCalendarAuthorization(spec.name, inputs, context)
    : app === "dropbox"
    ? dropboxAuthorization(spec.name, inputs, context, lookup)
    : calendar
    ? calendarAuthorization(app, spec.name, inputs, context.reviewedTarget, lookup, context.chatId)
    : mailAuthorization(app, spec.name, inputs, context.reviewedTarget, lookup, context.deliveryEffectId);
  const authorize: DirectAuthorization = (method, params) => {
    const requested = plan(method, params);
    // An edit reads its versioned resource before applying exactly the reviewed changes.
    const editing = calendar && !lookup && (approved === "write" || approved === "invite") && params.method === "GET";
    if (requested !== approved && !(editing && requested === "read")) {
      throw new Error("The account operation differs from the reviewed action.");
    }
    return requested;
  };
  authorize.observe = plan.observe;
  return authorize;
}
