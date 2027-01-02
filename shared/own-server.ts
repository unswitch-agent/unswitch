// What someone types to connect a model server of their own: anything that speaks OpenAI's Chat Completions format,
// such as vLLM, llama.cpp, Ollama, LM Studio or a gateway in front of several machines.
// The browser checks it for a quick answer and the broker checks it again.
import { httpTarget } from "./http-target.ts";
import { isRecord } from "./record.ts";

/** What Unswitch plans with when a server does not say how much a model can read at once. */
export const USUAL_CONTEXT = 32_768;
/** Less than this leaves no room for a chat beside the instructions and tools. */
export const MIN_CONTEXT = 8_192;
const MAX_CONTEXT = 10_000_000;
export const MAX_SERVER_MODELS = 200;

export interface OwnModel {
  /** The name the server knows the model by. */
  id: string;
  /** How many tokens it can read at once. Without it, `USUAL_CONTEXT` is used. */
  contextWindow?: number;
  images?: true;
  /** The person gave this name. It stays when the server lists its models without it. */
  typed?: true;
}

export interface OwnServer {
  address: string;
  models: OwnModel[];
}

/** People leave out http:// for a computer nearby. Everything else is taken to be on the internet, where only https is used. */
function isNearby(typed: string): boolean {
  const address = `http://${typed}`;
  if (!URL.canParse(address)) return false;
  const host = new URL(address).hostname;
  return !host.includes(".") || /^[\d.]+$/.test(host) || /\.(?:local|lan|home|internal|home\.arpa|localhost|ts\.net)$/.test(host);
}

/** The address requests are built on, from any address a server's documentation shows, or undefined. */
export function serverAddress(text: string): string | undefined {
  const typed = text.trim();
  if (!typed || /\s/.test(typed)) return undefined;
  const url = httpTarget(typed.includes("://") ? typed : `${isNearby(typed) ? "http" : "https"}://${typed}`);
  if (!url || url.search) return undefined;
  const path = url.pathname.replace(/\/+$/, "").replace(/\/(?:chat\/completions|completions|models|responses)$/, "");
  const address = url.origin + (path || "/v1");
  return address.length <= 300 ? address : undefined;
}

/** The short name a server goes by, such as `gpu-box:8000`. */
export const serverName = (address: string): string => new URL(address).host;

/** Servers use names with slashes, colons and spaces, for example `org/model:tag` or a path to a file. */
export const isModelName = (text: string): boolean => /^[\x21-\x7e](?:[\x20-\x7e]{0,198}[\x21-\x7e])?$/.test(text);

export const isContextWindow = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= MIN_CONTEXT && value <= MAX_CONTEXT;

/** Undefined when any part is not usable, so a typing mistake is never saved as something else. */
export function readOwnModel(value: unknown): OwnModel | undefined {
  if (!isRecord(value) || typeof value.id !== "string" || !isModelName(value.id)) return undefined;
  const { id, contextWindow, images, typed } = value;
  if (contextWindow !== undefined && !isContextWindow(contextWindow)) return undefined;
  if (images !== undefined && typeof images !== "boolean") return undefined;
  return { id, ...(contextWindow ? { contextWindow } : {}), ...(images ? { images } : {}), ...(typed === true ? { typed } : {}) };
}

/** Sent to look at a server or test one of its models. Without an address, the saved server and its key are used. */
export interface ServerRequest {
  address?: string;
  key?: string;
  /** Only for a test. */
  model?: OwnModel;
}

export function readServerRequest(value: unknown): ServerRequest | undefined {
  if (!isRecord(value)) return undefined;
  const { address, key } = value;
  if (address !== undefined && (typeof address !== "string" || serverAddress(address) !== address)) return undefined;
  if (key !== undefined && (typeof key !== "string" || !/^[\x21-\x7e]{0,4096}$/.test(key.trim()))) return undefined;
  const model = value.model === undefined ? undefined : readOwnModel(value.model);
  if (value.model !== undefined && !model) return undefined;
  return { ...(address ? { address } : {}), ...(key?.trim() ? { key: key.trim() } : {}), ...(model ? { model } : {}) };
}
