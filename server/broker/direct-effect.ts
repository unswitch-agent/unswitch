import { createHash } from "node:crypto";
import { isRecord } from "../../shared/record.ts";

export type DirectEffect = "read" | "write" | "send" | "delete" | "invite";
export interface DirectAuthorization {
  (method: string, params: Record<string, unknown>): DirectEffect;
  /** A conditional CalDAV edit is derived from the exact response to its reviewed GET. */
  observe?(method: string, params: Record<string, unknown>, result: unknown): void;
}

/** One IMAP session performs one typed operation. A move to Trash or Junk is
 * destructive. The adapter verifies the folder and its disposition again before moving. */
export function mailEffect(op: unknown, args?: unknown): Exclude<DirectEffect, "invite"> {
  switch (op) {
    case "listFolders": case "placement": case "search": case "read": case "readBatch": case "attachment": case "overview": case "download": return "read";
    case "send": return "send";
    case "draft": return "write";
    case "update": {
      // The network policy needs only the operation. All updates require write access.
      if (args === undefined) return "write";
      if (isRecord(args) && typeof args.action === "string") {
        const action = args.action.trim().toLowerCase();
        const placement = args.reviewedPlacement;
        if (action === "move" && isRecord(placement) && placement.kind === "delete") return "delete";
        if ((action === "move" || action === "archive") && isRecord(placement) && placement.kind === "share") return "write";
        if (["mark_read", "mark_unread", "star", "unstar"].includes(action) && placement === undefined) return "write";
      }
      throw new Error("Unsupported direct mail update or destination.");
    }
    case "delete": return "delete";
    default: throw new Error("Unsupported direct mail operation.");
  }
}

export function requiresDirectAuthorization(method: string, params: Record<string, unknown>) {
  // Credential verification cannot use a stored account. The broker separately
  // requires explicit credentials and restricts this branch to discovery.
  return method === "direct.macCalendarOp" || method === "direct.dropboxOp" || method === "direct.mailOp" || (method === "direct.caldavOp" && params.verifyCredentials === undefined);
}

/** The controller commits to the reviewed effect and the exact JSON on the
 * private channel. The broker recomputes this from its own one-use snapshot.
 * The ID identifies a live callback, and is never sufficient on its own. */
export function directBinding(method: string, params: Record<string, unknown>, effect: DirectEffect) {
  const digest = createHash("sha256").update(JSON.stringify([method, effect, params])).digest("hex");
  return (id: string) => `direct:${id}:${digest}`;
}
