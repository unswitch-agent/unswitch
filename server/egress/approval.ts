import { reviewJson } from "../../shared/review-json.ts";
import { createHash, randomUUID } from "node:crypto";
import type { WebAction } from "./request.ts";
import type { BuiltInConnectorId, WebPermission } from "../../shared/types.ts";
import { webScopes } from "../security/web-policy-ops.ts";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");

interface Pending {
  chat: string;
  action: WebAction;
  next: number;
  displayed: string;
  approved: boolean;
  automatic: boolean;
  trustRevision?: number;
  grantBinding?: number[][];
  allowPermanent: boolean | "domain" | "searches";
  allowDisclosureTrust: boolean;
  expires: number;
}

export interface ObservedWebDecision {
  commit: () => void;
  scope?: WebPermission;
  display?: { key: string; text: string };
  trustDisclosure?: BuiltInConnectorId;
}

/** Each signed card covers an exact action. A search includes its named fallback, in order. */
export class WebApprovals {
  private pending = new Map<string, Pending>();

  stage(
    chat: unknown,
    action: WebAction,
    automatic = false,
    allowPermanent: Pending["allowPermanent"] = action.operation !== "web_request",
    allowDisclosureTrust = false,
    trustRevision?: number,
    grantBinding?: number[][],
  ) {
    if (typeof chat !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(chat)) throw new Error("Invalid web review.");
    const now = Date.now();
    for (const [id, p] of this.pending) if (p.expires <= now) this.pending.delete(id);
    if (this.pending.size >= 64) throw new Error("Too many pending web requests.");
    const id = randomUUID();
    const text = reviewJson(action.operation === "web_search" ? { query: action.query, requests: action.requests } : action.requests[0]);
    const expires = now + 5 * 60_000;
    this.pending.set(id, {
      chat,
      action,
      next: 0,
      displayed: hash(text),
      expires,
      approved: automatic,
      automatic, trustRevision, grantBinding,
      allowPermanent: action.operation !== "web_request" && allowPermanent,
      allowDisclosureTrust: allowDisclosureTrust && (action.operation === "web_search" || action.operation === "web_fetch"),
    });
    return { id, details: text, expires };
  }

  observeDecisionOutcome(pathname: string, digest: string, raw: unknown): ObservedWebDecision | undefined {
    if (typeof raw !== "string" || Buffer.byteLength(raw) > 16384 || hash(raw) !== digest) return;
    let body: Record<string, unknown>;
    try { body = JSON.parse(raw); } catch { return; }
    if (!body || typeof body !== "object" || Array.isArray(body)) return;
    if (typeof body.partId !== "string") return;
    const p = this.pending.get(body.partId);
    if (!p || p.approved || pathname !== "/api/chats/" + p.chat + "/decisions") return;
    if (p.expires <= Date.now() || body.decision === "deny") { this.pending.delete(body.partId); return; }
    if (body.decision !== "approve" || typeof body.displayedHash !== "string" || body.displayedHash.toLowerCase() !== p.displayed) return;
    if (body.via !== undefined && body.via !== "click" && body.via !== "voice") return;
    if (body.via === "voice" && (body.always === true || body.webPermissionKind !== undefined)) return;
    if (body.always !== true && body.webPermissionKind !== undefined) return;
    const commit = () => { p.approved = true; };
    const selected = webScopes(p.action).find(s => s.kind === body.webPermissionKind);
    if (body.always === true) {
      if (body.via !== "click") return;
      if (body.webPermissionKind !== undefined) {
        if (!selected || (p.allowPermanent !== true && p.allowPermanent !== selected.kind)) return;
        return {
          commit,
          scope: selected,
          display: selected.kind === "query" || selected.kind === "page"
            ? { key: selected.kind + ":" + selected.value, text: p.action.query ?? p.action.requests[0]?.url ?? "" } : undefined,
        };
      }
      if (!p.allowDisclosureTrust || (p.action.operation !== "web_search" && p.action.operation !== "web_fetch")) return;
      return { commit, trustDisclosure: p.action.operation };
    }
    return { commit };
  }

  consume(id: unknown, chat: unknown, url: unknown) {
    if (typeof id !== "string") throw new Error("Missing web consent.");
    const p = this.pending.get(id);
    if (!p?.approved || p.chat !== chat || p.expires <= Date.now() || p.action.requests[p.next]?.url !== url) {
      this.pending.delete(id);
      throw new Error("This request needs fresh web consent.");
    }
    const request = p.action.requests[p.next++];
    if (!request) {
      this.pending.delete(id);
      throw new Error("This request needs fresh web consent.");
    }
    if (p.next === p.action.requests.length) this.pending.delete(id);
    return { request, action: p.action, automatic: p.automatic, trustRevision: p.trustRevision, grantBinding: p.grantBinding };
  }

  discard(id: unknown) { if (typeof id === "string") this.pending.delete(id); }

  clear() { this.pending.clear(); }
}
