// The address of someone's own model server is typed by them, so only a request their paired browser signed may introduce one.
// The runtime says which provider and model it means. It never says where a request goes or which key it carries.
import { isOwnServer } from "../../shared/own-server-ids.ts";
import { MAX_SERVER_MODELS, type OwnModel, type OwnServer, readServerRequest, type ServerRequest } from "../../shared/own-server.ts";
import { isolatedFetch } from "../egress/dispatch.ts";
import { listedModels, ownServerModel, ownServerSettings, savedOwnServer } from "../models/own-servers.ts";
import { ownServerAddresses } from "../security/ssrf.ts";
import type { EncryptedVaultStore } from "../store/credentials.ts";

const LIFETIME_MS = 60_000;
/** A server at home may first have to load the model, and may read a long chat slowly. */
const QUIET_MS = 10 * 60_000;
const REQUEST_MS = 30 * 60_000;
const LIST_MS = 15_000;

export type ServerStep = "list" | "test";
interface Account { server: OwnServer; key: string }
interface Approval { provider: string; step: ServerStep; request: ServerRequest; valid: () => boolean }
/** What a connection test uses. `fresh` when the saved server does not already have this address and key. */
export interface ServerTest extends Account { model: OwnModel; fresh: boolean }

/** Sends to one server only. The model library does not know about servers without a key, so that header is dropped here. */
function serverFetch(dataDir: string, { server, key }: Account): typeof fetch {
  const origin = new URL(server.address).origin;
  const send = isolatedFetch(dataDir, {
    authorize: url => {
      if (url.origin !== origin || !url.href.startsWith(server.address + "/")) throw new Error("Unknown model provider destination.");
    },
    ownAddresses: ownServerAddresses, idleTimeoutMs: QUIET_MS, timeoutMs: REQUEST_MS,
  });
  return async (input, init) => {
    const request = new Request(input, init);
    if (key) request.headers.set("authorization", `Bearer ${key}`);
    else request.headers.delete("authorization");
    return send(request);
  };
}

export class OwnServers {
  private approved?: Approval;
  /** The last list of each server, for the test that usually follows. */
  private listed = new Map<string, OwnServer>();

  constructor(private readonly vault: Pick<EncryptedVaultStore, "read" | "modify" | "writeSecret">) {}

  /** Called with the verified body of a request. What it returns replaces any earlier approval, also when this body is not usable. */
  review(provider: string, step: ServerStep, body: unknown, live: () => boolean): (() => void) | undefined {
    if (!isOwnServer(provider)) return undefined;
    const request = readServerRequest(body);
    return () => {
      const expires = Date.now() + LIFETIME_MS;
      const approved = request && { provider, step, request, valid: () => Date.now() < expires && live() };
      this.approved = approved;
      // A test that never starts must not leave the typed key in memory.
      setTimeout(() => { if (this.approved === approved) this.approved = undefined; }, LIFETIME_MS).unref();
    };
  }

  async saved(provider: string): Promise<Account | undefined> {
    const saved = await this.vault.read(provider);
    const server = saved?.type === "api_key" ? savedOwnServer(saved.env) : undefined;
    return server && saved?.type === "api_key" ? { server, key: saved.key ?? "" } : undefined;
  }

  /** The server an approved step is about. Each approval works once. */
  private async take(provider: string, step: ServerStep): Promise<(Account & { request: ServerRequest; fresh: boolean }) | undefined> {
    const approved = this.approved;
    this.approved = undefined;
    if (approved?.provider !== provider || approved.step !== step || !approved.valid()) return undefined;
    const { request } = approved;
    const saved = await this.saved(provider);
    const address = request.address ?? saved?.server.address;
    if (!address) return undefined;
    // The saved key belongs to the saved address. Another address gets the key typed with it, or none.
    const same = saved?.server.address === address ? saved : undefined;
    const key = request.key ?? same?.key ?? "";
    return { request, server: same?.server ?? { address, models: [] }, key, fresh: same?.key !== key };
  }

  /** Asks the server which models it has. Undefined when it does not say, which the format allows. */
  async list(provider: string, dataDir: string, signal: AbortSignal): Promise<{ models?: OwnModel[]; status?: number }> {
    const account = await this.take(provider, "list");
    if (!account) throw new Error("The server address was not confirmed. Enter it again.");
    this.listed.delete(provider);
    const { address } = account.server;
    const response = await serverFetch(dataDir, account)(`${address}/models`, {
      headers: { accept: "application/json" }, signal: AbortSignal.any([signal, AbortSignal.timeout(LIST_MS)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { status: response.status };
    }
    const models = listedModels(await response.json().catch(() => undefined));
    if (!models?.length) return {};
    this.listed.set(provider, { address, models });
    const known = new Map(account.server.models.map(model => [model.id, model]));
    return { models: models.map(model => ({ ...model, ...known.get(model.id) })) };
  }

  async test(provider: string, modelId: string): Promise<ServerTest> {
    const account = await this.take(provider, "test");
    const model = account?.request.model;
    if (!account || model?.id !== modelId) throw new Error("The server address was not confirmed. Enter it again and repeat the test.");
    // The model library hides why it could not connect, so an address that cannot be used is reported from here.
    await ownServerAddresses(new URL(account.server.address));
    return { server: account.server, key: account.key, fresh: account.fresh, model };
  }

  /** The model and the options that send a request to this server and nowhere else. */
  request(provider: string, account: Account, model: OwnModel, dataDir: string) {
    return {
      model: ownServerModel(provider, account.server.address, model),
      // The library refuses to start without a key. `serverFetch` sets or drops the real one.
      options: { apiKey: account.key || "none", fetch: serverFetch(dataDir, account) },
    };
  }

  /** Called after the model answered. Every model the server listed is kept, so all of them can be chosen. */
  async save(provider: string, { server, key, model, fresh }: ServerTest): Promise<void> {
    const last = this.listed.get(provider);
    this.listed.delete(provider);
    const list = last?.address === server.address ? last.models : undefined;
    const isListed = (id: string) => Boolean(list?.some(entry => entry.id === id));
    const merge = (models: OwnModel[]): OwnModel[] => {
      const known = new Map(models.map(entry => [entry.id, entry]));
      const { id, contextWindow, images } = model;
      const typed = list ? !isListed(id) : !known.has(id) || known.get(id)?.typed;
      const tested: OwnModel = { id, ...(contextWindow ? { contextWindow } : {}), ...(images ? { images } : {}), ...(typed ? { typed: true } : {}) };
      // A new list replaces the last one, so models that the server no longer has disappear here too.
      const others = list ? [
        ...models.filter(entry => entry.typed && !isListed(entry.id)),
        ...list.map(entry => ({ ...entry, ...known.get(entry.id), typed: undefined })),
      ] : models;
      return [tested, ...others.filter(entry => entry.id !== id)].slice(0, MAX_SERVER_MODELS);
    };
    if (fresh) return this.vault.writeSecret(provider, key, ownServerSettings({ address: server.address, models: merge(server.models) }));
    await this.vault.modify(provider, async saved => {
      const current = saved?.type === "api_key" ? savedOwnServer(saved.env) : undefined;
      // The server was removed or replaced while the test ran.
      if (saved?.type !== "api_key" || (saved.key ?? "") !== key || current?.address !== server.address) return undefined;
      return { ...saved, env: ownServerSettings({ ...current, models: merge(current.models) }) };
    });
  }
}
