// What Android's share menu gave to the installed app. public/phone-worker.js left it on this phone, and this window takes it
// from there once. It never came from the computer, so it has no folders, and nothing in it is an instruction.
import { type Handed, handedText, isHandedId, type LeftOut, MAX_HANDED, MAX_LEFT_NAMED, webLinks } from "@shared/handed-files";
import { SHARE_PATH } from "@shared/pins";
import { isRecord } from "@shared/record";
import { MAX_CONNECTOR_FILE_BYTES } from "@shared/connector-files";
import { t } from "@/lib/i18n";
import { isShared, SHARED_PREFIX } from "@/lib/browserSession";

/** Named the same in public/phone-worker.js, which can't import this. */
export const SHELF = "unswitch-shared";
const place = (id: string) => `${SHARE_PATH}/${id.slice(SHARED_PREFIX.length)}`;

/** Text that is only an address, with or without the title of its page, is a link. Other text stays whole. */
export function sharedWords(title: string, text: string, url: string): Pick<Handed, "links"> & { text?: string; cut?: true } {
  const words = text.split(/\s+/).filter(Boolean), inText = webLinks(words);
  const rest = words.filter(word => !webLinks([word]).length).join(" ");
  const onlyLinks = inText.length > 0 && (!rest || rest === title.split(/\s+/).filter(Boolean).join(" "));
  const links = webLinks([url, ...(onlyLinks ? inText : [])]), kept = onlyLinks ? undefined : handedText(text);
  return { ...(links.length ? { links } : {}), ...(kept ? { text: kept.text } : {}), ...(kept?.cut ? { cut: true } : {}) };
}

/** Texts that this window took, until it asks for them as files. */
const texts = new Map<string, string>();

export async function takeShared(id: string): Promise<Handed> {
  const shelf = isShared(id) && isHandedId(id.slice(SHARED_PREFIX.length)) && "caches" in window ? await caches.open(SHELF) : undefined;
  const found: unknown = await (await shelf?.match(place(id)))?.json();
  await shelf?.delete(place(id));
  if (!isRecord(found)) throw new Error(t("files.handed.shareAgain"));
  const text = (value: unknown) => typeof value === "string" ? value : "";
  const words = sharedWords(text(found.title), text(found.text), text(found.url)), given = Array.isArray(found.files) ? found.files.filter(isRecord) : [];
  const files: Handed["files"] = [], left: Handed["left"] = [];
  let more = 0;
  if (words.text) {
    texts.set(id, words.text);
    files.push({ index: -1, name: "", bytes: new Blob([words.text]).size, from: "selection" });
  }
  for (const [index, file] of given.entries()) {
    const name = text(file.name).split(/[\\/]/).at(-1)?.slice(-255) || t("files.handed.shared"), bytes = Number(file.bytes);
    if (file.kept === true && files.length < MAX_HANDED) files.push({ index, name, bytes });
    else if (left.length < MAX_LEFT_NAMED) left.push({ name, why: (bytes > MAX_CONNECTOR_FILE_BYTES ? "large" : "many") satisfies LeftOut });
    else more++;
  }
  return { files, folders: [], left, choose: true, ...(words.links ? { links: words.links } : {}), ...(words.cut ? { cut: true } : {}), ...(more ? { more } : {}) };
}

export async function sharedFile(id: string, index: number): Promise<Blob> {
  const text = index === -1 ? texts.get(id) : undefined;
  if (text !== undefined) return new Blob([text]);
  const file = await (await caches.open(SHELF)).match(`${place(id)}/${index}`);
  if (!file) throw new Error("This file is not on this phone anymore.");
  // A copy of its own, because the shelf is emptied before the message is sent.
  return new Blob([await file.arrayBuffer()], { type: file.headers.get("Content-Type") ?? "" });
}

/** Nothing of it stays on the phone once the message has it, or when the person closed it. */
export async function forgetShared(id: string): Promise<void> {
  texts.delete(id);
  if ("caches" in window) await caches.delete(SHELF);
}
