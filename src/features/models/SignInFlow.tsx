import { Button, LinkButton, Notice, Spinner, TextInput } from "@/design/ui";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { openBlankTab, safeExternalUrl } from "@/lib/safeUrl";
import { attempt, useApp } from "@/lib/store";
import type { SignInState } from "@shared/types";
import { CircleAlert, ExternalLink, LogIn } from "lucide-react";
import { useEffect, useRef, useState } from "react";

const ACTIVE: SignInState["status"][] = ["starting", "waiting", "finishing"];

/**
 * Browser sign-in flow shared by model providers (ChatGPT, OpenRouter, Claude Code) and Composio.
 * Keeps its place while the user signs in in another tab and never handles tokens in the browser.
 */
export function SignInFlow({ id, label, viaApp = false }: { id: string; label: string; viaApp?: boolean }) {
  const t = useT();
  const state = useApp((s) => s.signIns[id]) ?? { providerId: id, status: "idle" as const };
  const popup = useRef<Window | null>(null);
  const opened = useRef<string | null>(null);
  const [answer, setAnswer] = useState("");
  const active = ACTIVE.includes(state.status);

  const put = (next: SignInState) => useApp.setState((s) => ({ signIns: { ...s.signIns, [id]: next } }));

  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(
      () =>
        void api.signInStatus(id).then(
          (next) => useApp.setState((s) => ({ signIns: { ...s.signIns, [id]: next } })),
          () => undefined,
        ),
      2500,
    );
    return () => window.clearInterval(timer);
  }, [active, id]);

  useEffect(() => {
    const target = safeExternalUrl(state.url, true);
    if (target && opened.current !== target && popup.current && !popup.current.closed) {
      opened.current = target;
      popup.current.location.href = target;
    }
  }, [state.url]);

  const start = async () => {
    opened.current = null;
    setAnswer("");
    popup.current = openBlankTab();
    const next = await attempt(() => api.signInStart(id));
    if (next) put(next);
    else popup.current?.close();
  };

  const cancel = () => {
    popup.current?.close();
    void attempt(() => api.signInCancel(id)).then((next) => next && put(next));
  };

  if (state.status === "idle" || state.status === "done") {
    return (
      <Button variant="primary" size="lg" block icon={<LogIn className="size-4.5" />} onClick={start}>
        {label}
      </Button>
    );
  }

  if (state.status === "error") {
    return (
      <div>
        <Notice tone="bad" icon={<CircleAlert className="size-4" />} title={t("models.signInFailed")} className="mb-3">
          {state.error}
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
      <p className="mt-1.5 text-sm text-ink-2">
        {state.progress ?? (viaApp ? t("models.signInViaAppHint") : t("models.signInTabHint"))}
      </p>

      {state.code && (
        <p className="mt-3 text-sm text-ink-2">
          {t("models.enterCode")} <span className="rounded-md bg-surface px-2 py-1 font-mono text-base font-semibold tracking-widest text-ink">{state.code}</span>
        </p>
      )}

      {state.prompt?.kind === "select" && (
        <div className="mt-3 grid gap-2">
          <p className="text-sm font-medium text-ink">{state.prompt.message}</p>
          {state.prompt.options?.map((o) => (
            <Button key={o.id} onClick={() => void api.signInAnswer(id, state.prompt!.id, o.id).then(put, () => undefined)}>
              {o.label}
            </Button>
          ))}
        </div>
      )}

      {state.prompt && state.prompt.kind !== "select" && (
        <form
          className="mt-3"
          onSubmit={(e) => {
            e.preventDefault();
            const value = answer.trim();
            if (value) {
              setAnswer("");
              void api.signInAnswer(id, state.prompt!.id, value).then(put, () => undefined);
            }
          }}
        >
          <label className="block text-[0.8125rem] text-ink-2">
            {viaApp ? t("models.claudeSignInCode") : state.prompt.kind === "code" ? t("models.pasteAddress") : state.prompt.message}
            <span className="mt-1.5 flex gap-2">
              <TextInput
                value={answer}
                onChange={(e) => setAnswer(e.target.value)}
                type={state.prompt.kind === "secret" ? "password" : "text"}
                placeholder={viaApp ? "" : state.prompt.kind === "code" ? "http://localhost…" : (state.prompt.placeholder ?? "")}
                autoComplete="off"
                spellCheck={false}
                className="h-10 font-mono text-[0.8125rem]"
              />
              <Button type="submit" disabled={!answer.trim()}>
                {t("common.continue")}
              </Button>
            </span>
          </label>
        </form>
      )}

      <div className="mt-4 flex flex-wrap items-center gap-2">
        {(() => {
          const safeUrl = safeExternalUrl(state.url, true);
          return safeUrl ? (
            <LinkButton size="sm" href={safeUrl} target="_blank" rel="noreferrer noopener" className="h-9">
              <ExternalLink className="size-3.5" aria-hidden />
              {t("models.openSignInPage")}
            </LinkButton>
          ) : null;
        })()}
        <Button size="sm" variant="ghost" onClick={cancel}>
          {t("common.cancel")}
        </Button>
      </div>
    </div>
  );
}
