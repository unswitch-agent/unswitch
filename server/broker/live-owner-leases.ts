import { randomUUID } from "node:crypto";
import type { Duplex } from "node:stream";
import { validateLiveWindowIds, validateSelectedApps } from "./gemini-live-protocol.ts";

const OWNER_TTL_MS = 10_000;

interface Grant {
  channel: Duplex;
  browserId: string;
  owner: string;
  chatId: string;
  apps: string[];
  windowIds?: string[];
  allowCommits: boolean;
  allowDelegation: boolean;
  shareResults: boolean;
  claimed: boolean;
  expires: number;
  timer: NodeJS.Timeout;
  abort: AbortController;
}

/** The tab that owns Live in a chat. It alone sees and answers what its delegated tasks ask for. */
export interface LiveReviewer {
  sessionId: string;
  browserId: string;
  owner: string;
  signal: AbortSignal;
  valid: () => boolean;
}

/** A signed start is consumed once. Only signed heartbeats from the same tab can extend it.
 * Provider traffic, frames, silence on the microphone and approvals are deliberately unrelated. */
export class LiveOwnerLeases {
  private readonly grants = new Map<string, Grant>();
  private readonly ttl: number;

  constructor(private readonly authenticated: (id: string) => boolean, testTimeout?: number) {
    this.ttl = process.env.NODE_ENV === "test" && testTimeout !== undefined ? Math.max(50, testTimeout) : OWNER_TTL_MS;
  }

  private close(id: string): void {
    const grant = this.grants.get(id);
    if (!grant) return;
    this.grants.delete(id);
    clearTimeout(grant.timer);
    grant.abort.abort();
  }

  revoke(matches: (browserId: string, channel: Duplex) => boolean): void {
    for (const [id, grant] of this.grants) {
      if (matches(grant.browserId, grant.channel)) this.close(id);
    }
  }

  private valid(grant: Grant): boolean {
    return !grant.abort.signal.aborted && !grant.channel.destroyed &&
      Date.now() < grant.expires && this.authenticated(grant.browserId);
  }

  /** Called only after the broker has verified the local browser signature over the exact body and path. */
  commit(browserId: string, channel: Duplex, chatId: string, operation: string, rawBody: string): string | undefined {
    const body: Record<string, unknown> = JSON.parse(rawBody);
    if (!body || typeof body.liveOwner !== "string" || !/^[a-f0-9-]{36}$/.test(body.liveOwner)) return;
    if (operation === "heartbeat") {
      if (typeof body.sessionId !== "string") return;
      const grant = this.grants.get(body.sessionId);
      if (!grant || !this.valid(grant) || grant.browserId !== browserId || grant.channel !== channel ||
          grant.owner !== body.liveOwner || grant.chatId !== chatId) return;
      grant.expires = Date.now() + this.ttl;
      return body.sessionId;
    }
    if (operation !== "start" || body.consentConfirmed !== true || body.allowCommits === true || this.grants.size >= 16) return;
    const apps = validateSelectedApps(body.selectedApps);
    const windowIds = validateLiveWindowIds(body.windowIds);
    const id = "glive_" + randomUUID();
    const expire = () => {
      const grant = this.grants.get(id);
      if (!grant || !this.valid(grant)) return this.close(id);
      grant.timer = setTimeout(expire, grant.expires - Date.now()).unref();
    };
    this.grants.set(id, {
      browserId, channel, chatId, owner: body.liveOwner, apps, windowIds, allowCommits: false, claimed: false,
      allowDelegation: body.allowDelegation === true,
      shareResults: body.allowDelegation === true && body.shareResults === true,
      expires: Date.now() + this.ttl,
      timer: setTimeout(expire, this.ttl).unref(),
      abort: new AbortController(),
    });
    return id;
  }

  /** While Live owns a chat, no ordinary turn can use it. So whatever asks there was delegated by this tab. */
  reviewer(chatId: string | undefined): LiveReviewer | undefined {
    for (const [sessionId, grant] of this.grants) {
      if (!grant.claimed || grant.chatId !== chatId || !this.valid(grant)) continue;
      const { browserId, owner, abort: { signal } } = grant;
      return { sessionId, browserId, owner, signal, valid: () => this.valid(grant) };
    }
  }

  claim(channel: Duplex, params: Record<string, unknown>) {
    const id = String(params.sessionId ?? "");
    const grant = this.grants.get(id);
    if (!grant || grant.claimed || !this.valid(grant) || grant.channel !== channel || grant.chatId !== params.chatId ||
        JSON.stringify(grant.apps) !== JSON.stringify(params.selectedApps) ||
        JSON.stringify(grant.windowIds) !== JSON.stringify(params.windowIds) ||
        grant.allowCommits !== (params.allowCommits === true) ||
        grant.allowDelegation !== (params.allowDelegation === true) || grant.shareResults !== (params.shareResults === true)) {
      throw new Error("A fresh signed Live Desktop start on this computer is required.");
    }
    grant.claimed = true;
    return {
      allowCommits: grant.allowCommits, windowIds: grant.windowIds,
      signal: grant.abort.signal,
      valid: () => this.valid(grant),
      close: () => this.close(id),
    };
  }
}
