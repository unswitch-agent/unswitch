import { compile, int, obj, opt, str, type Static } from "@earendil-works/pi-schema";
import { isRecord } from "../../shared/record.ts";

export const SIGNAL_READS = ["list_chats", "read_messages"] as const;
export type SignalRead = (typeof SIGNAL_READS)[number];

const limit = opt(int({ minimum: 1, maximum: 50, description: "Maximum recent items to return. Defaults to 20." }));
export const signalParameters = {
  list_chats: obj({ limit }),
  read_messages: obj({
    chatId: opt(str({ pattern: "^[a-f0-9]{20}$", description: "Exact chatId from signal_list_chats. Omit for all recent chats." })),
    query: opt(str({ minLength: 1, maxLength: 200, description: "Literal text to find in recent messages. Case insensitive." })),
    limit,
  }),
};
export type SignalFilters = Static<typeof signalParameters.read_messages>;
const checks = {
  list_chats: compile(signalParameters.list_chats),
  read_messages: compile(signalParameters.read_messages),
};

// Validate both at review time and in the broker. Account selection belongs to Settings.
export function signalRequest(name: unknown, args: unknown): { name: SignalRead; args: SignalFilters } {
  const read = SIGNAL_READS.find(id => name === id);
  if (!read || !isRecord(args) || ![Object.prototype, null].includes(Object.getPrototypeOf(args)) ||
      Object.values(args).includes(undefined) || (typeof args.query === "string" && !args.query.trim()) ||
      !checks[read].check(args)) {
    throw new Error("Invalid Signal read.");
  }
  return { name: read, args: { ...args } };
}
