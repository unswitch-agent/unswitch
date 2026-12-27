import { Button, LinkButton, Notice, Spinner, TextInput } from "@/design/ui";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { openSignInTab, safeExternalUrl } from "@/lib/safeUrl";
import { attempt, useApp } from "@/lib/store";
import type { SignInState } from "@shared/types";
import { CircleAlert, ExternalLink, LogIn } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

// The full page and a compact dialog can observe the same provider. Only
// the most recent click can open a tab, and only in the view that owns it.
const pendingSignIns = new Map<string, symbol>();
const ACTIVE: SignInState["status"][] = ["starting", "waiting", "finishing"];
const PASTE = {
  fallback: { copy: "models.pasteAddress", wrong: "models.pasteAddressWrong", placeholder: "http://localhost…" },
  address: { copy: "models.pasteAddressRemote", wrong: "models.pasteAddressWrong", placeholder: "http://127.0.0.1…" },
  code: { copy: "models.pasteCode", wrong: "models.pasteCodeWrong", placeholder: "" },
} as const;

/**
 * Browser sign-in flow shared by model providers (ChatGPT, OpenRouter, Claude Code) and Composio.
 * Keeps its place while the user signs in in another tab and never handles tokens in the browser.
 */
export function SignInFlow({ id, label, viaApp = false }: { id: string; label: string; viaApp?: boolean }) {
  const t = useT();
  const state = useApp((s) => s.signIns[id]) ?? { providerId: id, status: "idle" as const };
  const pending = useRef<symbol | null>(null);
  const [started, setStarted] = useState<symbol>();
  const [answer, setAnswer] = useState("");
  const active = ACTIVE.includes(state.status);
  const paste = PASTE[state.prompt?.paste ?? "fallback"];
  const address = state.providerId === id && state.status === "waiting" ? safeExternalUrl(state.url, id !== "composio") : null;
  // The Composio broker only initiates account sign-in on its own Connect origin.
  const target = address && (id !== "composio" || new URL(address).origin === "https://connect.composio.dev")
    ? address : null;
  const invalidAddress = state.status === "waiting" && !!state.url && !target;

  const put = useCallback((next: SignInState) => useApp.setState((s) => ({ signIns: { ...s.signIns, [id]: next } })), [id]);

  useEffect(() => () => {
    if (pendingSignIns.get(id) === pending.current) pendingSignIns.delete(id);
  }, [id]);

  useEffect(() => {
    if (started && pendingSignIns.get(id) === started && state.status !== "starting") {
      pendingSignIns.delete(id);
      if (target) openSignInTab(target);
    }
    if (!active) return;
    const timer = window.setInterval(() => {
      const before = useApp.getState().signIns[id];
      void api.signInStatus(id).then((next) => {
        if (next.providerId === id && useApp.getState().signIns[id] === before) put(next);
      }, () => undefined);
    }, 2500);
    return () => window.clearInterval(timer);
  }, [active, id, put, started, state.status, target]);

  const start = async () => {
    if (pending.current === pendingSignIns.get(id)) return;
    const request = pending.current = Symbol();
    pendingSignIns.set(id, request);
    setAnswer("");
    const before = useApp.getState().signIns[id];
    const next = await attempt(() => api.signInStart(id));
    if (pendingSignIns.get(id) !== request) return;
    if (!next || next.providerId !== id) {
      pendingSignIns.delete(id);
      return;
    }
    // A newer sign-in event can arrive before the POST's initial snapshot.
    const latest = useApp.getState().signIns[id];
    if (latest === before || latest?.status === "starting") put(next);
    setStarted(request);
  };

  const cancel = () => {
    pendingSignIns.delete(id);
    void attempt(() => api.signInCancel(id)).then((next) => next && put(next));
  };

  const submit = (value: string) => {
    if (!state.prompt) return;
    void api.signInAnswer(id, state.prompt.id, value).then((next) => {
      // The live stream can already have advanced past the POST's waiting snapshot.
      if (next.providerId === id && useApp.getState().signIns[id] === state) put(next);
    }, () => undefined);
  };

  if (state.status === "idle" || state.status === "done") {
    return (
      <Button variant="primary" size="lg" block icon={<LogIn className="size-4.5" />} onClick={start}>
        {label}
      </Button>
    );
  }

  if (state.status === "error" || invalidAddress) {
    return (
      <div>
        <Notice tone="bad" icon={<CircleAlert className="size-4" />} title={t("models.signInFailed")} className="mb-3">
          {invalidAddress ? t("connectDialog.badUrl") : viaApp ? t("models.claudeSignInRetry") : state.error}
        </Notice>
        <Button variant="primary" size="lg" block onClick={start}>
          {t("common.tryAgain")}
        </Button>
      </div>
    );
  }

  return (
    <div className="rounded-2xl border border-accent-line bg-accent-soft/50 p-4" aria-live="polite">
      <p className="flex items-center gap-2.5 font-semibold text-ink">
        <Spinner className="text-accent" />
        {state.status === "starting" ? t("models.gettingSignInPage") : state.status === "finishing" ? t("models.finishingUp") : t("models.waitingSignIn")}
      </p>
      {(!viaApp || target || state.progress) && (
        <p className="mt-1.5 text-sm text-ink-2">
          {state.progress ?? (viaApp ? t("models.signInViaAppHint") : t("models.signInTabHint"))}
        </p>
      )}

      {state.code && (
        <p className="mt-3 text-sm text-ink-2">
          {t("models.enterCode")} <span className="rounded-md bg-surface px-2 py-1 font-mono text-base font-semibold tracking-widest text-ink">{state.code}</span>
        </p>
      )}

      {state.prompt?.kind === "select" && (
        <div className="mt-3 grid gap-2">
          <p className="text-sm font-medium text-ink">{state.prompt.message}</p>
          {state.prompt.options?.map((o) => (
            <Button key={o.id} onClick={() => submit(o.id)}>
              {o.label}
            </Button>
          ))}
        </div>
      )}

      {state.prompt && state.prompt.kind !== "select" && (
        // What is pasted can hold a one-time code, so voice control leaves it to the person.
        <form
          data-hands=""
          className="mt-3"
          onSubmit={(e) => {
            e.preventDefault();
            const value = answer.trim();
            if (value) {
              setAnswer("");
              submit(value);
            }
          }}
        >
          {state.prompt.rejected && <p role="alert" className="mb-1.5 text-[0.875rem] text-bad">{t(paste.wrong)}</p>}
          <label className="block text-[0.875rem] text-ink-2">
            {viaApp ? t("models.claudeSignInCode") : state.prompt.kind === "code" ? t(paste.copy) : state.prompt.message}
            <span className="mt-1.5 flex gap-2">
              <TextInput
                value={answer}
                onChange={(e) => setAnswer(e.target.value)}
                type={state.prompt.kind === "secret" ? "password" : "text"}
                placeholder={viaApp ? "" : state.prompt.kind === "code" ? (id === "composio" ? "https://…" : paste.placeholder) : (state.prompt.placeholder ?? "")}
                autoComplete="off"
                spellCheck={false}
                className="h-10 font-mono text-[0.875rem]"
              />
              <Button type="submit" disabled={!answer.trim()}>
                {t("common.continue")}
              </Button>
            </span>
          </label>
        </form>
      )}

      <div className="mt-4 flex flex-wrap items-center gap-2">
        {target && (
          <LinkButton size="sm" href={target} target="_blank" rel="noreferrer noopener" className="h-auto! min-h-9 max-w-full py-1.5">
            <ExternalLink className="size-3.5 shrink-0" aria-hidden />
            <span className="text-center whitespace-normal">{t("models.openSignInPage")}</span>
          </LinkButton>
        )}
        <Button size="sm" variant="ghost" onClick={cancel}>
          {t("common.cancel")}
        </Button>
      </div>
    </div>
  );
}
