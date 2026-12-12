import { jsonDetails } from "../../shared/review-json.ts";
import { getBrokerClient } from "../broker/client.ts";
import type { WebReply } from "../egress/dispatch.ts";
import { checkedWebRequest, webAction, type CheckedWebRequest, type WebAction } from "../egress/request.ts";
import { Parser } from "htmlparser2";
import { htmlText } from "../html-text.ts";
// RunSession obtains an exact permit. All three tools send through the same broker transport.
import { wrapUntrusted } from "../security/untrusted-text.ts";
import { int, obj, opt, str, oneOf } from "@earendil-works/pi-schema";
import type { WebPermission } from "../../shared/types.ts";
import { installedWebTargets } from "../../shared/web-policy.ts";
import { showInvisible } from "../connectors/review-card.ts";
import { registerToolProvider, type ApprovalRequest, type ToolContext, type Review, type ToolSpec } from "../core/tools.ts";
import { user } from "../store/db.ts";
import { evaluateWebAction, exactWebPermission } from "../security/web-policy-ops.ts";
import { httpTarget } from "../store/web-permissions.ts";

const SEARCH_BYTES = 512 * 1024;
const MAX_TEXT_CHARS = 14_000;

/** Extracts readable plain text and title from an HTML document. */
export const extractPageText = htmlText;

export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
}

function unwrapDdgHref(rawHref: string): string {
  const decoded = rawHref.trim();
  const full = decoded.startsWith("//") ? `https:${decoded}` : decoded.startsWith("/") ? `https://duckduckgo.com${decoded}` : decoded;
  try {
    const parsed = new URL(full);
    const ddgRedirect = parsed.protocol === "https:" && (parsed.hostname === "duckduckgo.com" || parsed.hostname.endsWith(".duckduckgo.com")) && /^\/l\/?$/.test(parsed.pathname);
    const uddg = ddgRedirect ? parsed.searchParams.get("uddg") : null;
    if (uddg && /^https?:\/\//i.test(uddg)) return uddg;
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.toString();
  } catch {
    // Ignore malformed result hrefs.
  }
  return "";
}

/** Detects if a search provider returned an anti-bot or CAPTCHA challenge page. */
export function isBotChallenge(html: string): boolean {
  return /anomaly-modal|cc=botnet|select all squares|verify you are human|g-recaptcha|cf-turnstile/i.test(html);
}

/** Parses search results from DuckDuckGo's public HTML search page. */
export function parseDuckDuckGoHtml(html: string, maxResults = 6): SearchHit[] {
  if (Buffer.byteLength(html) > SEARCH_BYTES) throw new Error("Search response exceeds the size limit.");
  const hits: SearchHit[] = [];
  let depth = 0;
  let capture: { depth: number; url?: string; chunks: string[] } | undefined;
  let last: SearchHit | undefined;
  new Parser({
    onopentag(name, attrs) {
      depth++;
      if (capture) return;
      const classes = (attrs.class ?? "").split(/\s+/);
      if (name === "a" && classes.includes("result__a")) {
        last = undefined;
        if (hits.length < maxResults) capture = { depth, url: unwrapDdgHref(attrs.href ?? ""), chunks: [] };
      } else if (last && !last.snippet && classes.includes("result__snippet")) capture = { depth, chunks: [] };
    },
    ontext(text) { capture?.chunks.push(text); },
    onclosetag() {
      if (capture?.depth === depth) {
        const text = capture.chunks.join("").replace(/\s+/g, " ").trim();
        if (capture.url && text) {
          last = { title: text, url: capture.url, snippet: "" };
          hits.push(last);
        } else if (capture.url === undefined && last) last.snippet = text;
        capture = undefined;
      }
      depth--;
    },
  }).end(html);
  return hits;
}

async function sendWebHop(ctx: ToolContext, url: string, signal?: AbortSignal) {
  const response = await getBrokerClient().call<WebReply>("web.send", { id: ctx.egressPermit, chat: ctx.chatId, url }, { signal });
  if (response.status >= 300 && response.status < 400) {
    let dest = url;
    if (response.location) {
      try {
        const resolved = new URL(response.location, url);
        if (httpTarget(resolved.href)) dest = resolved.href;
        else throw new Error("The server returned a non-HTTP redirect.");
      } catch (err) {
        if (err instanceof Error && err.message.includes("non-HTTP")) throw err;
        throw new Error("The server returned an invalid redirect address.");
      }
    }
    throw new Error("Request the redirect destination separately for review: " + wrapUntrusted("web-redirect", dest));
  }
  return { ...response, url, body: Buffer.from(response.bodyBase64, "base64").toString("utf8") };
}

async function wikipediaFallback(endpoint: string, maxResults: number, ctx: ToolContext, signal?: AbortSignal): Promise<SearchHit[]> {
  const res = await sendWebHop(ctx, endpoint, signal);
  if (res.status !== 200) return [];
  const data = JSON.parse(res.body) as [string, string[], string[], string[]];
  if (!Array.isArray(data) || !Array.isArray(data[1]) || !Array.isArray(data[3])) return [];
  const titles = data[1];
  const descriptions = Array.isArray(data[2]) ? data[2] : [];
  const urls = data[3];
  const hits: SearchHit[] = [];
  for (let i = 0; i < titles.length && hits.length < maxResults; i++) {
    if (titles[i] && urls[i]) {
      hits.push({ title: String(titles[i]), url: String(urls[i]), snippet: String(descriptions[i] ?? "") });
    }
  }
  return hits;
}

function hostLabel(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./, "");
  } catch {
    return "web page";
  }
}

/** True when `rawUrl` matches a URL pasted verbatim by the user in their prompt for this turn. */
export function isUserProvidedUrl(rawUrl: string, userUrls?: readonly string[]): boolean {
  const target = httpTarget(rawUrl);
  if (!userUrls?.length || !target) return false;
  let targetHash = "";
  try {
    targetHash = new URL(rawUrl).hash;
  } catch {
    return false;
  }
  return userUrls.some((value) => {
    const supplied = httpTarget(value);
    if (!supplied) return false;
    let suppliedHash = "";
    try {
      suppliedHash = new URL(value).hash;
    } catch {
      return false;
    }
    // Reject extra fragments that the user did not supply (relevant when URLs are forwarded in JSON args).
    if (targetHash && targetHash !== suppliedHash) return false;
    return (
      supplied.href === target.href ||
      (supplied.origin === target.origin && supplied.pathname === target.pathname && !target.search)
    );
  });
}

function evaluateRuntimeWebAction(userId: string, action: WebAction) {
  const { settings, connections } = user(userId);
  return evaluateWebAction(
    action,
    settings.webRules ?? [],
    installedWebTargets(connections),
    settings.removedConnectorWebRules ?? [],
    settings.webPermissions ?? [],
  );
}

function searchCard(query: string, ctx: ToolContext): ApprovalRequest {
  const pt = user(ctx.userId).settings.locale === "pt-BR";
  const shown = showInvisible(query);
  const destination = pt ? "DuckDuckGo e, como alternativa, Wikipédia" : "DuckDuckGo, with Wikipedia as a fallback";
  return {
    kind: "send",
    app: "web",
    webPermission: exactWebPermission("query", query),
    exactWebTargetLabel: shown,
    webPermissionAlternatives: [{ kind: "searches" }],
    title: pt ? "Pesquisar na web" : "Search the web",
    fields: [
      { label: pt ? "Busca" : "Query", value: shown },
      { label: pt ? "Destino" : "Destination", value: destination },
      ...(ctx.privateDataRead ? [{
        label: pt ? "Motivo" : "Why asking",
        value: pt
          ? "Esta conversa tem dados privados. Confira o texto que será enviado ao serviço de busca."
          : "This chat has private context. Review the words sent to the search provider.",
      }] : []),
    ],
  };
}

function fetchCard(url: URL, ctx: ToolContext): ApprovalRequest {
  const pt = user(ctx.userId).settings.locale === "pt-BR";
  const domain: WebPermission = { kind: "domain", value: url.origin };
  const userSupplied = isUserProvidedUrl(url.href, ctx.userPromptUrls);
  const reason = ctx.privateDataRead
    ? (pt ? "Esta conversa tem dados privados. Confira o endereço completo que será enviado." : "This chat has private context. Review the full address being sent.")
    : userSupplied
      ? (pt ? "Você pediu para abrir este endereço." : "You asked to open this address.")
      : (pt ? "O assistente escolheu este endereço." : "This address was chosen by the assistant.");
  return {
    kind: "send",
    app: "web",
    webPermission: exactWebPermission("page", url.href),
    exactWebTargetLabel: url.href,
    webPermissionAlternatives: [domain],
    title: pt ? `Abrir ${url.hostname}` : `Read ${url.hostname}`,
    fields: [
      { label: "URL", value: url.href, source: "server" },
      { label: pt ? "Motivo" : "Why asking", value: reason, source: "server" },
    ],
    details: url.href,
  };
}

function requestCard(req: CheckedWebRequest, ctx: ToolContext): ApprovalRequest {
  const pt = user(ctx.userId).settings.locale === "pt-BR";
  const bodyTooLong = typeof req.body === "string" && req.body.length > 12_000;
  const bodyPreview = bodyTooLong ? `${req.body!.slice(0, 12_000)}\n…` : req.body;
  let headerTruncated = false;
  const headerFields = Object.entries(req.headers)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, value]) => {
      if (value.length > 600) headerTruncated = true;
      return {
        label: pt ? `Cabeçalho (${name})` : `Header (${name})`,
        value: value.length > 600 ? `${value.slice(0, 600)}…` : value,
        source: "argument" as const,
      };
    });
  return {
    kind: "send",
    app: "web",
    noAlways: true,
    oneTimeReason: "custom-http-request",
    title: pt ? "Enviar solicitação HTTP" : "Send HTTP request",
    fields: [
      { label: pt ? "Método" : "Method", value: req.method, source: "server" },
      { label: pt ? "Destino" : "Destination", value: req.url, source: "server" },
      ...headerFields,
      ...(req.bodyBase64 === undefined ? [] : [{ label: pt ? "Corpo binário" : "Binary body", value: Buffer.from(req.bodyBase64, "base64").length + " bytes", source: "server" as const }]),
    ],
    body: bodyPreview,
    ...(bodyTooLong || headerTruncated ? { partial: true } : {}),
    ...jsonDetails(req),
  };
}

export const WEB_TOOLS: ToolSpec[] = [
  {
    outboundDisclosure: (args, ctx) => {
      const action = webAction("web_search", args);
      const query = action.query!;
      return {
        destination: action.requests.map(r => new URL(r.url).origin).join(" / "),
        outgoing: { query },
        card: searchCard(query, ctx),
      };
    },
    brokeredHttp: true, name: "web_search", scheduledConnector: "web_search",
    label: "Search the web",
    app: "web",
    live: true,
    readsPrivateData: false,
    readsUntrustedExternal: true,
    description:
      "Search the public web for up-to-date facts, news, weather, prices, documentation, or websites. Use the user's own search phrase when it answers the request. Route all general public web lookups through this tool.",
    parameters: obj({
      query: str({ description: "Clear search query." }),
      maxResults: opt(int({ minimum: 1, maximum: 10, description: "Maximum results to return (default 6)." })),
    }),
    running: (a) => (typeof a?.query === "string" && a.query.trim() ? `Searching the web for “${a.query.trim().slice(0, 80)}”` : "Searching the web"),
    recheckBeforeRun: true,
    review: (args, ctx) => {
      let action: WebAction;
      try { action = webAction("web_search", args); }
      catch { return { outcome: "refuse", reason: "Provide a search query." }; }
      const evaluated = evaluateRuntimeWebAction(ctx.userId, action);
      if (evaluated.outcome === "deny") return { outcome: "refuse", reason: evaluated.reason };
      if (evaluated.outcome === "allow") return { outcome: "allow" };
      return { outcome: "ask", request: searchCard(action.query!, ctx) };
    },
    run: async (args, ctx, signal) => {
      const action = webAction("web_search", args);
      const query = action.query!;
      const maxResults = Math.max(1, Math.min(10, Math.trunc(Number(args?.maxResults)) || 6));
      const [duckDuckGoRequest, wikipediaRequest] = action.requests;

      let hits: SearchHit[] = [];
      let blocked = false;

      if (duckDuckGoRequest) {
        try {
          const res = await sendWebHop(ctx, duckDuckGoRequest.url, signal);
          if (res.status === 200 && !isBotChallenge(res.body)) {
            hits = parseDuckDuckGoHtml(res.body, maxResults);
          } else if (res.status === 202 || res.status === 429 || isBotChallenge(res.body)) {
            blocked = true;
          }
        } catch (err) {
          if (signal?.aborted) throw err;
          // Fall through to Wikipedia reference fallback.
        }
      }

      if (!hits.length && wikipediaRequest) {
        try {
          hits = await wikipediaFallback(wikipediaRequest.url, maxResults, ctx, signal);
        } catch (err) {
          if (signal?.aborted) throw err;
          // Ignore fallback errors.
        }
      }

      if (!hits.length) {
        const note = blocked
          ? "Web search was temporarily rate-limited or gated by a bot check. If you have a specific URL, use web_fetch directly, or tell the user you could not query the search engine right now."
          : `No web search results found for "${query}".`;
        return { text: note, summary: blocked ? "Search rate-limited" : "No results found" };
      }

      const formatted = hits
        .map((h, i) => `${i + 1}. ${h.title}\n   URL: ${h.url}${h.snippet ? `\n   ${h.snippet}` : ""}`)
        .join("\n\n");

      return {
        text: wrapUntrusted("web-search", formatted),
        summary: `Found ${hits.length} ${hits.length === 1 ? "result" : "results"}`,
      };
    },
  },
  {
    outboundDisclosure: (args, ctx) => {
      const action = webAction("web_fetch", args);
      const firstReq = action.requests[0];
      if (!firstReq) throw new Error("Provide a public HTTP or HTTPS address.");
      const target = new URL(firstReq.url);
      return {
        destination: target.origin,
        outgoing: { url: target.href },
        card: fetchCard(target, ctx),
      };
    },
    brokeredHttp: true, name: "web_fetch", scheduledConnector: "web_fetch",
    label: "Read web page",
    app: "web",
    live: true,
    readsPrivateData: false,
    readsUntrustedExternal: true,
    description:
      "Default tool for reading any public HTTP or HTTPS web page, article, blog post, paper, or documentation URL (fast, read-only, no Hosted Browser required). Always use web_fetch first before considering Hosted Browser (browser_open). When following a search result, pass its returned URL exactly. If the page redirects to another site, request the reported address through this tool.",
    parameters: obj({
      url: str({ description: "Full public https:// or http:// URL to read." }),
    }),
    running: (a) => `Reading ${typeof a?.url === "string" && a.url.trim() ? hostLabel(a.url.trim()) : "web page"}`,
    recheckBeforeRun: true,
    review: (args, ctx) => {
      let action: WebAction;
      try { action = webAction("web_fetch", args); }
      catch { return { outcome: "refuse", reason: "Provide a public HTTP or HTTPS address without embedded credentials." }; }
      const evaluated = evaluateRuntimeWebAction(ctx.userId, action);
      if (evaluated.outcome === "deny") return { outcome: "refuse", reason: evaluated.reason };
      if (evaluated.outcome === "allow") return { outcome: "allow" };
      const firstReq = action.requests[0];
      if (!firstReq) return { outcome: "refuse", reason: "Provide a public HTTP or HTTPS address without embedded credentials." };
      return { outcome: "ask", request: fetchCard(new URL(firstReq.url), ctx) };
    },
    run: async (args, ctx, signal) => {
      const action = webAction("web_fetch", args);
      const firstReq = action.requests[0];
      if (!firstReq) throw new Error("Provide a public HTTP or HTTPS address.");
      const res = await sendWebHop(ctx, firstReq.url, signal);
      if (res.status >= 400) {
        return {
          text: wrapUntrusted("web-page", `Fetching ${res.url} returned HTTP ${res.status}.`),
          summary: `HTTP ${res.status}`,
        };
      }

      const isHtml = /html|xml/i.test(res.contentType) || /^\s*<!doctype|^\s*<html/i.test(res.body);
      let content: string;
      let title = "";
      if (isHtml) {
        const parsed = extractPageText(res.body);
        title = parsed.title;
        content = parsed.text;
      } else {
        content = res.body.trim();
      }

      const truncated = content.length > MAX_TEXT_CHARS ? `${content.slice(0, MAX_TEXT_CHARS)}\n[Truncated]` : content;
      const header = [`URL: ${res.url}`, ...(title ? [`Title: ${title}`] : [])].join("\n");

      return {
        text: wrapUntrusted("web-page", `${header}\n\n${truncated || "(No readable text found on this page.)"}`),
        summary: `Read ${hostLabel(res.url)}`,
      };
    },
  },
];

function reviewWebRequest(args: Record<string, unknown>, ctx: ToolContext): Review {
  let action: WebAction;
  try { action = webAction("web_request", args); }
  catch (error) { return { outcome: "refuse", reason: error instanceof Error ? error.message : "Invalid request." }; }
  const evaluated = evaluateRuntimeWebAction(ctx.userId, action);
  if (evaluated.outcome === "deny") return { outcome: "refuse", reason: evaluated.reason };
  const firstReq = action.requests[0];
  if (!firstReq) return { outcome: "refuse", reason: "Invalid request." };
  return { outcome: "ask", request: requestCard(firstReq, ctx) };
}

export const WEB_REQUEST: ToolSpec = {
  brokeredHttp: true, name: "web_request", scheduledConnector: "web_request", label: "HTTP request", app: "web", live: true, recheckBeforeRun: true,
  readsPrivateData: false,
  readsUntrustedExternal: true,
  description: "Make a public HTTP request. Connector-protected destinations require their own tool. Review includes outgoing data.",
  parameters: obj({ url: str(), method: oneOf(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]),
    headers: opt(obj({ accept: opt(str()), "accept-language": opt(str()), "content-type": opt(str()) })), body: opt(str()), bodyBase64: opt(str({ description: "Exact binary body in base64, in place of body." })) }),
  running: () => "Requesting web resource",
  review: reviewWebRequest,
  outboundDisclosure: (args, ctx) => {
    const request = checkedWebRequest(args);
    return {
      destination: new URL(request.url).origin,
      outgoing: request,
      opaque: request.bodyBase64 !== undefined,
      card: requestCard(request, ctx),
    };
  },
  run: async (args, ctx, signal) => {
    const req = checkedWebRequest(args);
    const response = await sendWebHop(ctx, req.url, signal);
    const text = response.body;
    return { text: wrapUntrusted("web-response", text.slice(0, MAX_TEXT_CHARS)), summary: "HTTP " + response.status,
      httpResponse: { status: response.status, contentType: response.contentType, body: response.bodyBase64, encoding: "base64" } };
  },
};

registerToolProvider({
  id: "web",
  // Every provider (including Claude Code, which runs with --tools "") uses Unswitch's gated,
  // SSRF-hardened web_search and web_fetch tools so no outbound request bypasses RunSession.gate().
  tools: () => [...WEB_TOOLS, WEB_REQUEST],
});
