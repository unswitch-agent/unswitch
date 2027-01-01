// OpenRouter's sign-in on this computer. The model library has one too, but it stops waiting after five minutes, and
// people who first have to create an account need longer. It also takes any free port, which Windows may not open.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import type { OAuthAuth, OAuthCredential } from "@earendil-works/pi-ai";
import { asRecord } from "../../shared/record.ts";
import { createPiModels } from "../models/pi-models.ts";
import { fixedOriginFetch } from "../security/http-gateway.ts";
import { onReachablePort, signInDeadline } from "./sign-in-listener.ts";
import { signInPage } from "./sign-in-return.ts";

const ORIGIN = "https://openrouter.ai";
const HOST = "127.0.0.1";
const TIMED_OUT = "OpenRouter sign-in timed out";

/** The code from the address that the browser came back to, or the code itself. */
function pastedCode(text: string) {
  const value = text.trim();
  return URL.canParse(value) ? new URL(value).searchParams.get("code") : value;
}

async function keyFor(code: string, verifier: string, signal: AbortSignal): Promise<OAuthCredential> {
  const limit = AbortSignal.timeout(30_000);
  try {
    const reply = await fixedOriginFetch([ORIGIN])(ORIGIN + "/api/v1/auth/keys", {
      method: "POST", redirect: "error",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: "S256" }),
      signal: AbortSignal.any([signal, limit]),
    });
    const key = reply.ok ? asRecord(await reply.json())?.key : undefined;
    if (typeof key !== "string" || !key) throw new Error(`OpenRouter did not return a key (HTTP ${reply.status})`);
    return { type: "oauth", access: key, refresh: "", expires: Number.MAX_SAFE_INTEGER };
  } catch (error) {
    throw limit.aborted && !signal.aborted ? new Error(TIMED_OUT) : error;
  }
}

/** Opens the address that the browser comes back to. OpenRouter sends no `state`, so a random path protects it. */
async function listen() {
  const path = `/oauth/callback/${randomUUID()}`;
  let accept: (code: string) => void = () => undefined, refuse: (error: Error) => void = () => undefined;
  const returned = new Promise<string>((resolve, reject) => { accept = resolve; refuse = reject; });
  let waiting: ServerResponse | undefined;
  const page = (response: ServerResponse, status: number, ok = false) => {
    response.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" });
    response.end(signInPage(ok, "OpenRouter"));
  };
  const server = createServer((request, response) => {
    const address = request.url ?? "/";
    const url = URL.canParse(address, ORIGIN) ? new URL(address, ORIGIN) : undefined;
    if (request.method !== "GET" || url?.pathname !== path) return page(response, 404);
    const code = url.searchParams.get("code");
    if (waiting || (!code && !url.searchParams.get("error"))) return page(response, 400);
    waiting = response;
    if (code) accept(code);
    else refuse(new Error("OpenRouter refused the sign-in"));
  });
  await onReachablePort(port => new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, HOST, () => { server.off("error", reject); resolve(); });
  }));
  const bound = server.address();
  if (!bound || typeof bound === "string") throw new Error("The sign-in address did not open");
  return {
    address: `http://${HOST}:${bound.port}${path}`,
    returned,
    /** The browser sees how the sign-in ended. Connections it keeps open must not hold this up. */
    close(ok: boolean) {
      if (waiting) page(waiting, ok ? 200 : 502, ok);
      server.close();
      server.closeAllConnections();
    },
  };
}

const openRouterSignIn: OAuthAuth["login"] = async interaction => {
  const deadline = signInDeadline(interaction.signal);
  const verifier = randomBytes(32).toString("base64url");
  const browser = await listen();
  const answered = new AbortController();
  let ok = false;
  try {
    const stopped = new Promise<never>((_, reject) => {
      const stop = () => reject(new Error(interaction.signal.aborted ? "Login cancelled" : TIMED_OUT));
      if (deadline.aborted) stop();
      else deadline.addEventListener("abort", stop, { once: true });
    });
    stopped.catch(() => undefined);
    const url = new URL("/auth", ORIGIN);
    url.search = new URLSearchParams({
      callback_url: browser.address,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    }).toString();
    interaction.notify({ type: "auth_url", url: url.href });
    const pasted = interaction.prompt({
      type: "manual_code", message: "Paste the code or the address from your browser.", placeholder: browser.address, signal: answered.signal,
    }).then(pastedCode);
    const code = await Promise.race([browser.returned, pasted, stopped]);
    if (!code) throw new Error("Missing authorization code");
    const credential = await Promise.race([keyFor(code, verifier, deadline), stopped]);
    ok = true;
    return credential;
  } finally {
    answered.abort();
    browser.close(ok);
  }
};

/** The models as the Vault Broker uses them: only here can somebody sign in. */
export const createBrokerModels = (vault: Parameters<typeof createPiModels>[0]) => createPiModels(vault, openRouterSignIn);
