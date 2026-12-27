// Model sign-ins started on a paired phone or computer. Neither provider can return there: ChatGPT accepts
// only `127.0.0.1`, which is that device itself, and OpenRouter can list an app publicly under any other
// return address, which would show this computer's private Tailscale name. So the person pastes the result.
// The model library keeps the PKCE verifier and exchanges the code; this only changes what it shows and asks.
import type { AuthEvent, AuthPrompt } from "@earendil-works/pi-ai";
import { brandCopy } from "../../shared/brand.ts";

type Ask = (prompt: unknown, signal: AbortSignal) => Promise<string>;

/** OpenRouter shows the code on its own page when no return address is given. */
function openRouterCodePage(address: string): string {
  const url = new URL(address);
  url.searchParams.delete("callback_url");
  url.searchParams.set("key_label", brandCopy().name);
  return url.href;
}

/** The address that device could not open, if it is complete and from this sign-in. A refusal counts, so it ends. */
export function returnAddress(text: string, redirect: string | null, state: string | null, complete: readonly string[] = ["code"]): string | undefined {
  if (!redirect || !URL.canParse(text)) return undefined;
  const pasted = new URL(text);
  const expected = new URL(redirect);
  const { searchParams: got } = pasted;
  // A phone's browser can switch the address to https before it gives up, so only the scheme may differ.
  if (pasted.host !== expected.host || pasted.pathname !== expected.pathname) return undefined;
  if (got.get("state") !== state) return undefined;
  if (!got.get("error") && !complete.every(name => got.get(name))) return undefined;
  expected.search = pasted.search;
  return expected.href;
}

const shownCode = (text: string) => /^[\w.~+=-]{8,512}$/.test(text) ? text : undefined;

export function remoteModelSignIn(providerId: string, emitEvent: (event: unknown) => void, ask: Ask, signal: AbortSignal) {
  const paste = providerId === "openrouter" ? "code" : "address";
  let authorization: URLSearchParams | undefined;
  return {
    signal,
    notify(event: AuthEvent) {
      if (event.type !== "auth_url") return emitEvent({ kind: "notify", event });
      const url = paste === "code" ? openRouterCodePage(event.url) : event.url;
      authorization = new URL(url).searchParams;
      emitEvent({ kind: "notify", event: { ...event, url } });
    },
    /** Asks again after anything else is pasted, so a slip does not end the sign-in. It can hold a code, so it is never logged. */
    async prompt(prompt: AuthPrompt): Promise<string> {
      if (prompt.type !== "manual_code") return ask(prompt, signal);
      const waiting = prompt.signal ? AbortSignal.any([signal, prompt.signal]) : signal;
      for (let rejected = false; ; rejected = true) {
        const text = (await ask({ type: prompt.type, message: prompt.message, paste, rejected }, waiting)).trim();
        const answer = paste === "code" ? shownCode(text) : authorization && returnAddress(text, authorization.get("redirect_uri"), authorization.get("state"), ["code", "client_id"]);
        if (answer) return answer;
      }
    },
  };
}
