// Messages the person opened, in this window's memory only. Reading one again within the same visit needs no new request.
import type { OpenMessage } from "@shared/pages";
import { registerLogoutCleanup } from "@/lib/store";
import { pageApi } from "./pageApi";

/** About how many bytes the words and the pictures of all of them may take together. */
const MOST = 50_000_000;
interface Opened { message: Promise<OpenMessage | null>; pictures: Record<string, string>; size: number }
/** The one that was read last comes last. */
const opened = new Map<string, Opened>();
registerLogoutCleanup(() => opened.clear());

/** Makes room for what arrived. The one that was read last stays, whatever its size, because it is on screen. */
function grow(one: Opened, by: number) {
  one.size += by;
  let all = 0;
  for (const { size } of opened.values()) all += size;
  for (const [id, { size }] of [...opened].slice(0, -1)) {
    if (all <= MOST) return;
    opened.delete(id);
    all -= size;
  }
}

function entry(id: string): Opened {
  const known = opened.get(id);
  if (known) opened.delete(id);
  const one = known ?? { message: pageApi.openMessage(id).catch(() => null), pictures: {}, size: 0 };
  opened.set(id, one);
  // A character of the text can take two bytes. A picture's take one.
  if (!known) void one.message.then(message => { if (message) grow(one, 2 * (message.text.length + (message.html?.length ?? 0))); });
  return one;
}

export const readMessage = (id: string) => entry(id).message;
export const forgetMessage = (id: string) => { opened.delete(id); };
/** Pictures from the web that the person asked for, so they are still there when the message is opened again. */
export const picturesOf = (id: string): Readonly<Record<string, string>> => entry(id).pictures;
/** Loads them and answers how many there were. They stay with the message as it was opened, so a late answer brings none back. */
export async function loadPictures(id: string, urls: string[]): Promise<number> {
  const one = entry(id);
  const found = await pageApi.pictures(urls).then(({ pictures }) => pictures, () => ({}));
  Object.assign(one.pictures, found);
  grow(one, Object.values<string>(found).reduce((sum, { length }) => sum + length, 0));
  return Object.keys(found).length;
}
