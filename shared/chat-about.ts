// What a message written on a tile's page is about. The window only names it: the app looks the content up by itself, so
// nothing a page shows can pass for something the person typed. See server/pages/context.ts.
import { isRecord } from "./record.ts";

export interface ChatAbout {
  tile: string;
  /** What the message box said goes along. Only the person sees it, never the assistant. */
  label: string;
  /** Messages, events or tasks. */
  ids?: string[];
  /** They are simply what the page showed, and nobody picked them. */
  whole?: true;
  /** The days in view. */
  from?: string;
  to?: string;
}

/** What the app found for it. This never goes back to the window. */
export interface PageContext {
  about: ChatAbout;
  /** Goes in front of what the person typed. */
  text: string;
  evidence: { source: string; text: string; incomplete?: boolean }[];
}

export const MAX_ABOUT = 100;
const word = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max && !/[\p{Cc}]/u.test(value);
const moment = (value: unknown): value is string => word(value, 40) && Number.isFinite(Date.parse(value));

export function readChatAbout(value: unknown): ChatAbout | undefined {
  if (!isRecord(value) || !word(value.tile, 100) || !word(value.label, 200)) return;
  const { tile, label, ids, whole, from, to } = value;
  if (ids !== undefined && (!Array.isArray(ids) || ids.length > MAX_ABOUT || !ids.every(id => word(id, 200)))) return;
  if ((from !== undefined || to !== undefined) && (!moment(from) || !moment(to))) return;
  return { tile, label, ...(ids ? { ids: ids as string[] } : {}), ...(whole === true ? { whole } : {}), ...(from ? { from: String(from), to: String(to) } : {}) };
}
