import { randomUUID } from "node:crypto";
import { asRecord, isRecord } from "../../shared/record.ts";
import {
  parseUberReply, uberArgs, UberCliError, uberPending, uberProfile, type UberOperation, type UberReply,
} from "../connectors/uber-operations.ts";
import { rideReview, type RideResult, type RideReview, type UberConnection } from "../connectors/uber-review.ts";
import { createAsyncQueue } from "../core/async-lock.ts";
import { isolatedFetch } from "../egress/dispatch.ts";
import type { EncryptedVaultStore } from "../store/credentials.ts";
import { UBER_VAULT_KEY } from "../store/vault-paths.ts";
import { authorizeProviderSend, providerAuthority } from "./provider-authority.ts";
import { uberRuntime, type UberSession } from "./uber-login.ts";
import { hashUber, uberBundle, uberHost } from "./uber-profile.ts";
import { runUberCli } from "./uber-worker.ts";

type Grant = UberConnection & { fingerprint: string; managed?: UberSession };
interface Pending {
  chat: string;
  enrollment: string;
  review: RideReview;
  preview: UberReply["preview" | "cancelPreview"];
  record: unknown;
  approved: boolean;
}
const blocked = () => new UberCliError("blocked");
const auth = () => new UberCliError("auth");
const account = (g: Grant): UberConnection => ({
  profile: g.profile, enrollment: g.enrollment, accountId: g.accountId, label: g.label, external: !g.managed,
});

export class BrokerUber {
  private pending = new Map<string, Pending>();
  private queue = createAsyncQueue();
  private lifetime = new AbortController();
  private loginTicket?: { token: string; channel: object; live: () => boolean; expires: number };
  private preparing?: Promise<string>;
  private refreshed?: { fingerprint: string; session: string };

  constructor(private readonly vault: EncryptedVaultStore, private readonly dataDir: string,
    private readonly host = uberHost, private readonly invoke = runUberCli,
    private readonly runtime = uberRuntime) {}

  close() {
    this.lifetime.abort();
    this.preparing = undefined;
    this.loginTicket = undefined;
    this.lifetime = new AbortController();
    this.pending.clear();
    this.refreshed = undefined;
  }

  disconnect() {
    this.close();
    this.vault.eraseBlobs([UBER_VAULT_KEY]);
    return true;
  }

  private saved() {
    if (this.vault.locked) throw auth();
    return this.vault.readBlob<Grant>(UBER_VAULT_KEY);
  }

  private check(grant: Grant) {
    const session = grant.managed ? grant.managed.session : this.host.session(uberProfile(grant.profile));
    if (grant.managed && !/^[a-f0-9]{64}$/.test(grant.managed.key)) throw auth();
    if (this.vault.locked || grant.fingerprint !== hashUber(session)) throw auth();
    return session;
  }

  status() {
    const grant = this.saved();
    if (!grant) return null;
    try {
      this.check(grant);
      return account(grant);
    } catch {
      this.close();
      return null;
    }
  }

  private browser(abort: AbortSignal, progress: (percent: number) => void) {
    if (!this.preparing) {
      const signal = AbortSignal.any([this.lifetime.signal, abort]);
      const install = this.runtime.prepare(this.dataDir, signal, progress).finally(() => {
        if (this.preparing === install) this.preparing = undefined;
      });
      this.preparing = install;
    }
    return this.preparing;
  }

  async prepare(abort: AbortSignal, progress: (percent: number) => void) {
    await this.browser(abort, progress);
    return true;
  }

  // Only the committed Settings request can authorize opening a login window.
  // The subsequent cancellable RPC must originate on the same channel.
  authorizeLogin(channel: object, live: () => boolean) {
    if (this.saved() || !live()) throw blocked();
    const token = randomUUID();
    this.loginTicket = { token, channel, live, expires: Date.now() + 30_000 };
    return token;
  }

  async signIn(token: unknown, channel: object, abort: AbortSignal) {
    const ticket = this.loginTicket;
    if (!ticket || ticket.token !== token || ticket.channel !== channel) throw blocked();
    this.loginTicket = undefined;
    if (ticket.expires <= Date.now() || !ticket.live()) throw blocked();
    const revoked = new AbortController();
    const signal = AbortSignal.any([abort, this.lifetime.signal, revoked.signal, AbortSignal.timeout(300_000)]);
    const check = () => {
      if (this.vault.locked || !ticket.live()) revoked.abort();
    };
    const watcher = setInterval(check, 1000);
    try {
      return await this.queue(async () => {
        check();
        signal.throwIfAborted();
        if (this.saved()) throw blocked();
        const executable = await this.browser(signal, () => {});
        check();
        signal.throwIfAborted();
        return this.runtime.login(executable, signal, managed => {
          check();
          signal.throwIfAborted();
          return this.enroll("unswitch", signal, managed, ticket.live);
        });
      });
    } finally {
      clearInterval(watcher);
    }
  }

  // Older installations can keep an explicitly linked external profile.
  connect(raw: unknown) {
    const profile = uberProfile(raw);
    const signal = this.lifetime.signal;
    return this.queue(() => this.enroll(profile, signal));
  }

  private async enroll(profile: string, signal: AbortSignal, managed?: UberSession, live?: () => boolean) {
    signal.throwIfAborted();
    if (this.saved()) throw blocked();
    this.pending.clear();
    this.refreshed = undefined;
    const session = managed?.session ?? this.host.session(profile);
    const grant: Grant = { profile, fingerprint: hashUber(session), enrollment: randomUUID(), accountId: "", label: "", managed };
    const { reply } = await this.execute(grant, "me", {}, signal);
    signal.throwIfAborted();
    if (this.saved() || (live && !live())) throw blocked();
    grant.accountId = hashUber(reply.uuid);
    grant.label = managed ? reply.name : reply.name + " · " + profile;
    this.vault.writeBlob(UBER_VAULT_KEY, grant);
    return account(grant);
  }

  // A model-provided identifier is never sufficient. The signed decision
  // must cover the same chat, one-time card ID and visible trip details.
  decide(pathname: string, raw: string) {
    let decision;
    try { decision = asRecord(JSON.parse(raw)); } catch { return; }
    if (!decision || typeof decision.partId !== "string") return;
    const p = this.pending.get(decision.partId);
    if (!p || pathname !== "/api/chats/" + p.chat + "/decisions") return;
    if (decision.decision !== "approve" || decision.always || decision.webPermissionKind || decision.browserSession ||
        (decision.via !== "voice" && decision.via !== "click" && decision.via !== undefined) ||
        decision.displayedHash !== hashUber(p.review.details) || p.review.expires <= Date.now()) {
      this.pending.delete(decision.partId);
      return;
    }
    p.approved = true;
  }

  private async execute<K extends UberOperation>(grant: Grant, op: K, args: unknown, signal: AbortSignal, pending?: Pending) {
    const session = this.check(grant);
    const authorize = () => {
      signal.throwIfAborted();
      this.check(grant);
      if (op !== "me" && this.saved()?.enrollment !== grant.enrollment) throw auth();
      if (pending && (pending.review.expires <= Date.now() || this.host.frozen())) throw blocked();
    };
    authorize();
    const result = await this.invoke({
      ...(grant.managed ? { bundle: uberBundle(), key: grant.managed.key } : this.host.credentials(grant.profile)),
      dataDir: this.dataDir, profile: grant.profile,
      session: this.refreshed?.fingerprint === grant.fingerprint ? this.refreshed.session : session,
      op, args, pending: pending?.record, signal,
      send: isolatedFetch(this.dataDir, { authorize, responseLimit: 4 * 1024 * 1024, requestLimit: 512 * 1024, timeoutMs: 20_000 }),
    });
    signal.throwIfAborted();
    const reply = parseUberReply(grant.profile, op, result.envelope);
    if (!pending) authorize();
    if (grant.managed) {
      // Preserve provider cookie rotations across restarts. A late response
      // must never recreate a disconnected account.
      if (result.session !== session) {
        grant.managed.session = result.session;
        grant.fingerprint = hashUber(result.session);
        if (op !== "me" && this.saved()?.enrollment === grant.enrollment) this.vault.writeBlob(UBER_VAULT_KEY, grant);
      }
    } else {
      this.refreshed = { fingerprint: grant.fingerprint, session: result.session };
    }
    return { reply, record: result.pending };
  }

  async call(params: Record<string, unknown>, abort: AbortSignal): Promise<RideResult> {
    const { op, args, chat, enrollment, locale } = params;
    if (typeof chat !== "string" || !/^[\w-]{1,128}$/.test(chat) || typeof locale !== "string" || !providerAuthority()) throw blocked();
    const signal = AbortSignal.any([abort, this.lifetime.signal]);
    return this.queue(async () => {
      await authorizeProviderSend();
      signal.throwIfAborted();
      const grant = this.saved();
      if (!grant || !enrollment || enrollment !== grant.enrollment) throw auth();
      if (this.host.frozen()) this.pending.clear();
      for (const [id, p] of this.pending) if (p.review.expires <= Date.now()) this.pending.delete(id);
      if (op === "book" || op === "cancel") {
        if (!isRecord(args) || Object.keys(args).length !== 1 || typeof args.previewId !== "string") throw blocked();
        const p = this.pending.get(args.previewId);
        if (!p?.approved || p.chat !== chat || p.enrollment !== grant.enrollment || op !== p.review.action) throw blocked();
        // Consume before any I/O. All other outstanding quotes are obsolete.
        this.pending.clear();
        const confirm = { confirm: p.preview.confirmToken };
        if (op === "cancel") {
          const { reply } = await this.execute(grant, "cancel", confirm, signal, p);
          if (!("trip" in p.preview) || reply.tripUuid !== p.preview.trip.uuid) throw blocked();
          return { result: { status: "cancelled" } };
        }
        const { reply } = await this.execute(grant, "book", confirm, signal, p);
        if (!("ride" in p.preview) || reply.requoted || reply.ride !== p.preview.ride.name || reply.fare !== p.preview.ride.fare) throw blocked();
        return { result: { status: "requested", ride: reply.ride, fare: reply.fare } };
      }
      if (op === "estimate" || op === "status") {
        const { reply } = await this.execute(grant, op, uberArgs(op, args), signal);
        if ("trip" in reply && reply.trip) {
          const { uuid: _id, ...trip } = reply.trip;
          return { result: { ...reply, trip } };
        }
        return { result: reply };
      }
      if (op !== "preview" && op !== "cancelPreview") throw blocked();
      for (const [id, p] of this.pending) if (p.chat === chat) this.pending.delete(id);
      if (this.host.frozen() || this.pending.size >= 16) throw blocked();
      const input = uberArgs(op, args);
      const { reply, record } = await this.execute(grant, op, input, signal);
      if ("ride" in reply && (!("product" in input) || (input.maxFare !== undefined && reply.ride.amount > input.maxFare) ||
          (input.product !== reply.ride.id && input.product.toLowerCase() !== reply.ride.name.toLowerCase()))) throw blocked();
      const expires = uberPending(grant.profile, reply, record);
      if (expires <= Date.now() || this.host.frozen()) throw blocked();
      const review = rideReview(locale, reply, grant.label, randomUUID(), expires);
      this.pending.set(review.id, { chat, enrollment: grant.enrollment, review, preview: reply, record, approved: false });
      return { review, result: { status: "preview", previewId: review.id, action: review.action, fields: review.fields } };
    });
  }
}
