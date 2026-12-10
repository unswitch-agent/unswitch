import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { safeRmTree } from "../store/private.ts";

export const desktopChatKey = (chatId: string) => createHash("sha256").update(chatId).digest("hex");
export const desktopScope = (chatId: string) => desktopChatKey(chatId) + "-" + randomUUID();
export const isDesktopScope = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{64}-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);

export function desktopEraseFilter(scope: unknown, chatKey: unknown): (name: string) => boolean {
  if (scope !== undefined && !isDesktopScope(scope)) throw new Error("Invalid desktop session.");
  if (chatKey !== undefined && (typeof chatKey !== "string" || !/^[a-f0-9]{64}$/.test(chatKey))) throw new Error("Invalid desktop chat.");
  return name => {
    const id = name.startsWith("ad-") ? name.slice(3) : "";
    return isDesktopScope(id) && (!scope || scope === id) && (!chatKey || id.startsWith(chatKey + "-"));
  };
}

// The parent belongs to the harness. Only immediate, validated session directories are removed.
export function eraseDesktopScopes(parent: string, filter: (name: string) => boolean) {
  if (!fs.existsSync(parent)) return;
  for (const name of fs.readdirSync(parent)) if (filter(name)) safeRmTree(path.join(parent, name));
}
