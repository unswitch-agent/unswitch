import type { DisclosureInput } from "../../shared/disclosure.ts";
import { httpTarget } from "../../shared/http-target.ts";
import { assertPublicHostLiteral } from "../security/ssrf.ts";

export interface CheckedWebRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
  bodyBase64?: string;
}

export function checkedWebRequest(args: Record<string, unknown>): CheckedWebRequest {
  if (typeof args.url !== "string" || args.url.length > 8192) throw new Error("Invalid destination.");
  const target = httpTarget(args.url);
  if (!target) throw new Error("Invalid destination.");
  assertPublicHostLiteral(target);
  const url = target.href;
  const method = args.method;
  if (typeof method !== "string" || !["GET", "HEAD", "POST", "PATCH", "PUT", "DELETE"].includes(method)) throw new Error("Unsupported HTTP method.");
  if (args.body !== undefined && (typeof args.body !== "string" || Buffer.byteLength(args.body) > 256 * 1024 || method === "HEAD" || method === "GET")) throw new Error("Invalid request body.");
  if (args.bodyBase64 !== undefined) {
    if (typeof args.bodyBase64 !== "string" || args.bodyBase64.length > 349528 || args.body !== undefined || method === "HEAD" || method === "GET") throw new Error("Invalid binary body.");
    const bytes = Buffer.from(args.bodyBase64, "base64");
    if (bytes.length > 256 * 1024 || bytes.toString("base64") !== args.bodyBase64) throw new Error("Invalid binary body.");
  }
  const headers: Record<string, string> = {};
  if (args.headers !== undefined) {
    if (!args.headers || typeof args.headers !== "object" || Array.isArray(args.headers)) throw new Error("Invalid HTTP headers.");
    for (const [name, value] of Object.entries(args.headers)) {
      const key = name.toLowerCase();
      if (!["accept", "accept-language", "content-type"].includes(key) || typeof value !== "string") {
        throw new Error("Unsupported HTTP header.");
      }
      const trimmed = value.trim();
      if (!trimmed || trimmed.length > 1024 || /[^ -~]/.test(trimmed)) {
        throw new Error("Unsupported HTTP header.");
      }
      headers[key] = trimmed;
    }
  }
  return { url, method, headers, ...(typeof args.body === "string" ? { body: args.body } : {}), ...(typeof args.bodyBase64 === "string" ? { bodyBase64: args.bodyBase64 } : {}) };
}


type WebOperation = "web_fetch" | "web_search" | "web_request";
export interface WebAction {
  operation: WebOperation;
  requests: CheckedWebRequest[];
  query?: string;
}

export function webAction(operation: unknown, args: unknown): WebAction {
  if (!args || typeof args !== "object") throw new Error("Invalid web action.");
  const input = args as Record<string, unknown>;
  if (operation === "web_request") return { operation, requests: [checkedWebRequest(input)] };
  const get = (url: string) => checkedWebRequest({ method: "GET", url,
    headers: { accept: "text/html,application/json,text/plain;q=0.9,*/*;q=0.5", "accept-language": "en-US,en;q=0.9" } });
  if (operation === "web_fetch" && typeof input.url === "string") return { operation, requests: [get(input.url)] };
  if (operation !== "web_search" || typeof input.query !== "string" || !input.query.trim() || input.query.length > 8192)
    throw new Error("Invalid search.");
  const query = input.query.trim();
  const limit = Math.max(1, Math.min(10, Math.trunc(Number(input.maxResults)) || 6));
  return { operation, query, requests: [
    get("https://html.duckduckgo.com/html/?q=" + encodeURIComponent(query)),
    get("https://en.wikipedia.org/w/api.php?action=opensearch&search=" + encodeURIComponent(query) + "&limit=" + limit + "&namespace=0&format=json"),
  ] };
}

/** The readable query as well as both wire URLs go to the offline reviewer. All fields are untrusted data. */
export function webReviewPayload(action: WebAction, intent: unknown, sources: unknown, recentPrivateResult?: unknown): DisclosureInput {
  return {
    operation: action.operation,
    destination: action.requests.map(r => new URL(r.url).origin),
    outgoing: action.query === undefined ? action.requests : { query: action.query, requests: action.requests },
    intent: typeof intent === "string" ? intent : "",
    sources: Array.isArray(sources) ? sources.map(String) : [],
    ...(typeof recentPrivateResult === "string" ? { recentPrivateResult } : {}),
  };
}

export function webReviewInput(action: WebAction, intent: unknown, sources: unknown, recentPrivateResult?: unknown) {
  return JSON.stringify(webReviewPayload(action, intent, sources, recentPrivateResult));
}
