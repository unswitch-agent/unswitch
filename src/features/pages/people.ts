// Who a name belongs to, from the people who wrote to this inbox. The page looks it up by itself, so the assistant never
// learns the address, and the person sees it before anything is sent.
import type { PageMessage } from "@shared/pages";
import { matching } from "@/features/screen/match";
import { useApp } from "@/lib/store";
import { addressesIn, bare, looksLikeAddress } from "./mailDraft";

const written = ({ from, address = "" }: PageMessage) => from && from !== address && !/[",;<>@\\]/.test(from) ? `${from} <${address}>` : address;

/** `unknown`: a name that fits nobody, or more than one person. It is left out. */
export function addressesOf(names: string): { to: string; unknown: boolean } {
  const people = new Map<string, PageMessage>();
  for (const { messages } of useApp.getState().pages.inbox.sources) for (const message of messages) if (message.address && !people.has(bare(message.address))) people.set(bare(message.address), message);
  const known = [...people.values()].map(message => ({ message, words: [message.from, message.address], open: () => undefined }));
  const found = addressesIn(names).map(name => {
    if (looksLikeAddress(name)) return name;
    const fits = matching(name, known);
    return fits.length === 1 && fits[0] ? written(fits[0].message) : "";
  });
  return { to: found.filter(Boolean).join(", "), unknown: found.includes("") };
}
