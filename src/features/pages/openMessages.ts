// Messages the person opened, in this window's memory only. Reading one again within the same visit needs no new request.
import type { OpenMessage } from "@shared/pages";
import { pageApi } from "./pageApi";

const KEPT = 40;
interface Opened { message: Promise<OpenMessage | null>; pictures: Record<string, string> }
const opened = new Map<string, Opened>();

function entry(id: string): Opened {
  const known = opened.get(id);
  if (known) return known;
  const fresh: Opened = { message: pageApi.openMessage(id).catch(() => null), pictures: {} };
  opened.set(id, fresh);
  const [oldest] = opened.keys();
  if (opened.size > KEPT && oldest) opened.delete(oldest);
  return fresh;
}

export const readMessage = (id: string) => entry(id).message;
export const forgetMessage = (id: string) => { opened.delete(id); };
/** Pictures from the web that the person asked for, so they are still there when the message is opened again. */
export const picturesOf = (id: string) => entry(id).pictures;
