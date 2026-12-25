// English UI message catalog (canonical key registry), in two files: what the first screen needs, and the rest.
// All other locale files must satisfy `Record<MessageKey, Message>` so missing keys fail typecheck.

import type { Message, PluralMessage } from "../../shared/i18n.ts";
import { later } from "./en/later.ts";
import { startup } from "./en/startup.ts";

export const en = { ...startup, ...later } as const;

export type MessageKey = keyof typeof en;
// A translation may need inflections even where the English count is invariant.
export type Messages = {
  [K in MessageKey]: typeof en[K] extends string
    ? typeof en[K] extends `${string}{count}${string}` ? Message : string
    : PluralMessage;
};
