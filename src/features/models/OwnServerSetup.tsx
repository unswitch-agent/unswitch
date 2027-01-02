import { isContextWindow, isModelName, MIN_CONTEXT, type OwnModel, serverAddress, serverName, USUAL_CONTEXT } from "@shared/own-server";
import type { ModelInfo, ProviderInfo, VerifyResult } from "@shared/types";
import { CircleAlert, CircleCheck, RefreshCw } from "lucide-react";
import { RadioGroup } from "radix-ui";
import { useId, useState } from "react";
import { Button, Checkbox, Field, Notice, RadioCard, SecretInput, Spinner, TextInput } from "@/design/ui";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { useGone } from "@/lib/useGone";

type Work = "looking" | "testing" | undefined;
type Trouble = Pick<VerifyResult, "problem" | "hint" | "detail">;

/** With a longer list, a search field is quicker than scrolling. */
const MANY_MODELS = 8;
const plain = { autoComplete: "off", autoCapitalize: "none", spellCheck: false } as const;

/** Connects one server that speaks OpenAI's format, and chooses a model on it. */
export function OwnServerSetup({ provider, onDone }: { provider: ProviderInfo; onDone: (model: ModelInfo) => void }) {
  const t = useT();
  const id = useId();
  const saved = provider.status === "ready" ? provider.server : undefined;
  const [changing, setChanging] = useState(false);
  const [address, setAddress] = useState(saved?.address ?? "");
  const [left, setLeft] = useState(false);
  const [key, setKey] = useState("");
  /** What the server answered. An empty list means that it does not name its models. */
  const [found, setFound] = useState<OwnModel[]>();
  const [query, setQuery] = useState("");
  const [chosen, setChosen] = useState("");
  const [typing, setTyping] = useState(false);
  const [context, setContext] = useState("");
  const [images, setImages] = useState(false);
  const [work, setWork] = useState<Work>();
  const [trouble, setTrouble] = useState<Trouble>();
  const [showDetail, setShowDetail] = useState(false);
  const [ready, setReady] = useState<ModelInfo>();
  const gone = useGone();

  const entering = !saved || changing;
  const target = entering ? serverAddress(address) : saved.address;
  const wrongAddress = left && address.trim() !== "" && !target;
  const keepsKey = Boolean(provider.keyHint) && target === saved?.address;
  const models = found ?? (entering ? undefined : saved.models);
  const byName = typing || (models !== undefined && models.length === 0);
  const shown = models?.filter((model) => model.id.toLowerCase().includes(query.trim().toLowerCase())) ?? [];

  const name = chosen.trim();
  const tokens = context.trim() === "" ? undefined : Number(context);
  const wrongContext = tokens !== undefined && !isContextWindow(tokens);
  const model: OwnModel | undefined = isModelName(name) && !wrongContext
    ? { id: name, ...(tokens ? { contextWindow: tokens } : {}), ...(images ? { images: true as const } : {}) }
    : undefined;

  const choose = (next: OwnModel | undefined) => {
    setChosen(next?.id ?? "");
    setContext(next?.contextWindow ? String(next.contextWindow) : "");
    setImages(Boolean(next?.images));
    setTrouble(undefined);
  };
  /** What was found belongs to the address and key it was found with. */
  const startOver = () => {
    setFound(undefined);
    setTyping(false);
    setQuery("");
    choose(undefined);
  };
  const connection = { ...(entering && target ? { address: target } : {}), ...(key.trim() ? { key: key.trim() } : {}) };
  const noAnswer = (err: unknown): Trouble => ({ problem: t("models.runtimeNoAnswer"), hint: err instanceof Error ? err.message : t("models.tryAgainMoment") });

  const look = async () => {
    if (!target || work) return;
    setWork("looking");
    setTrouble(undefined);
    setShowDetail(false);
    try {
      const answer = await api.serverModels(provider.id, connection);
      if (gone.current) return;
      if (answer.problem) return setTrouble(answer);
      const list = answer.models ?? [];
      setFound(list);
      setTyping(false);
      setQuery("");
      choose(list.find((entry) => entry.id === name) ?? (list.length === 1 ? list[0] : undefined));
    } catch (err) {
      if (!gone.current) setTrouble(noAnswer(err));
    } finally {
      if (!gone.current) setWork(undefined);
    }
  };

  const test = async () => {
    if (!model || !target || work) return;
    setWork("testing");
    setTrouble(undefined);
    setShowDetail(false);
    try {
      const { result, providers } = await api.verify(provider.id, { ...connection, model });
      useApp.getState().setProviders(providers);
      if (gone.current) return;
      if (!result.ok || !result.model) return setTrouble({ ...result, problem: result.problem ?? t("common.actionFailed") });
      const answered = result.model;
      setKey("");
      setChanging(false);
      setReady(answered);
      window.setTimeout(() => { if (!gone.current) onDone(answered); }, 650);
    } catch (err) {
      if (!gone.current) setTrouble(noAnswer(err));
    } finally {
      if (!gone.current) setWork(undefined);
    }
  };

  return (
    <div className="mt-5 space-y-5">
      {!entering && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-ok-soft px-4 py-3">
          <p className="flex min-w-0 items-center gap-2 text-sm font-medium text-ink">
            <CircleCheck className="size-4 shrink-0 text-ok" aria-hidden />
            <span className="min-w-0 wrap-anywhere">{t("models.server.connected", { name: serverName(saved.address) })}</span>
          </p>
          <Button size="sm" variant="ghost" disabled={Boolean(work)} onClick={() => { setChanging(true); setAddress(saved.address); startOver(); }}>
            {t("models.server.change")}
          </Button>
        </div>
      )}

      {entering && (
        <form className="space-y-5" onSubmit={(e) => { e.preventDefault(); void look(); }}>
          <Field label={t("models.server.address")} htmlFor={`${id}-address`} hint={t("models.server.addressHelp")} error={wrongAddress ? t("models.server.addressError") : undefined}>
            <TextInput
              id={`${id}-address`}
              value={address}
              onChange={(e) => { setAddress(e.target.value); startOver(); }}
              onFocus={() => setLeft(false)}
              onBlur={() => setLeft(true)}
              placeholder="http://192.168.1.20:8000/v1"
              inputMode="url"
              disabled={Boolean(work)}
              {...plain}
              aria-invalid={wrongAddress || undefined}
              aria-describedby={`${id}-address-desc`}
            />
          </Field>
          <Field label={t("models.server.key")} htmlFor={`${id}-key`}
            hint={keepsKey ? t("models.server.keyKept", { hint: provider.keyHint!.replace(/•/g, "") }) : t("models.server.keyHelp")}>
            <SecretInput id={`${id}-key`} value={key} disabled={Boolean(work)} onChange={(e) => { setKey(e.target.value); startOver(); }} />
          </Field>
          {!models && (
            <Button type="submit" variant="primary" size="lg" block disabled={!target || Boolean(work)}>
              {work === "looking" ? <><Spinner className="shrink-0 text-white" />{t("models.server.finding")}</> : t("models.server.find")}
            </Button>
          )}
        </form>
      )}

      {models && (
        <div>
          <div className="mb-1.5 flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
            <p className="text-sm font-medium text-ink">{t("models.modelLabel")}</p>
            <Button size="sm" variant="ghost" disabled={Boolean(work)} onClick={() => void look()}>
              {work === "looking" ? <Spinner className="size-3.5" /> : <RefreshCw className="size-3.5" aria-hidden />}
              {t("models.server.refresh")}
            </Button>
          </div>
          {models.length > 0 && !typing && (
            <div className="space-y-2.5">
              {models.length > MANY_MODELS && (
                <TextInput type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t("models.searchPlaceholder")} aria-label={t("models.searchAria")} />
              )}
              {shown.length > 0 ? (
                <RadioGroup.Root
                  value={chosen}
                  onValueChange={(next) => choose(models.find((entry) => entry.id === next))}
                  disabled={Boolean(work)}
                  aria-label={t("models.modelLabel")}
                  className="grid max-h-72 gap-2 overflow-y-auto overscroll-contain pr-1"
                >
                  {shown.map((entry) => <RadioCard key={entry.id} value={entry.id} title={<span className="wrap-anywhere">{entry.id}</span>} />)}
                </RadioGroup.Root>
              ) : (
                <p className="rounded-2xl bg-sunken px-4 py-3 text-sm text-ink-3">{t("models.noMatches", { query: query.trim() })}</p>
              )}
            </div>
          )}
          {byName && (
            <Field label={t("models.server.modelName")} htmlFor={`${id}-model`} hint={t(models.length ? "models.server.modelNameHelp" : "models.server.noList")}>
              <TextInput
                id={`${id}-model`}
                value={chosen}
                onChange={(e) => { setChosen(e.target.value); setTrouble(undefined); }}
                onKeyDown={(e) => e.key === "Enter" && void test()}
                placeholder="llama-3.3-70b"
                disabled={Boolean(work)}
                {...plain}
                aria-describedby={`${id}-model-desc`}
              />
            </Field>
          )}
          {models.length > 0 && (
            <button
              type="button"
              disabled={Boolean(work)}
              onClick={() => { setTyping((now) => !now); choose(undefined); }}
              className="mt-2 rounded-md text-left text-[0.875rem] text-ink-3 underline decoration-line-strong underline-offset-4 hover:text-ink disabled:opacity-50"
            >
              {t(typing ? "models.server.showList" : "models.server.typeName")}
            </button>
          )}
        </div>
      )}

      {models && name !== "" && (
        <>
          <Field label={t("models.server.context")} htmlFor={`${id}-context`} hint={t("models.server.contextHelp", { usual: USUAL_CONTEXT })}
            error={wrongContext ? t("models.server.contextError", { min: MIN_CONTEXT }) : undefined}>
            <TextInput
              id={`${id}-context`}
              value={context}
              onChange={(e) => { setContext(e.target.value.replace(/\D/g, "")); setTrouble(undefined); }}
              placeholder={String(USUAL_CONTEXT)}
              inputMode="numeric"
              disabled={Boolean(work)}
              {...plain}
              aria-invalid={wrongContext || undefined}
              aria-describedby={`${id}-context-desc`}
            />
          </Field>
          <Checkbox checked={images} disabled={Boolean(work)} onChange={setImages}>{t("models.server.images")}</Checkbox>
        </>
      )}

      <div aria-live="polite">
        {trouble && (
          <Notice tone="bad" icon={<CircleAlert className="size-4" />} title={trouble.problem} className="mb-4">
            <p>{trouble.hint}</p>
            {trouble.detail && (
              <>
                <button type="button" onClick={() => setShowDetail((now) => !now)} className="mt-1.5 rounded text-xs text-ink-3 underline underline-offset-4">
                  {t(showDetail ? "models.hideTechnical" : "models.showTechnical")}
                </button>
                {showDetail && <pre className="mt-2 max-h-32 overflow-auto rounded-lg bg-surface p-2.5 font-mono text-xs whitespace-pre-wrap text-ink-2">{trouble.detail}</pre>}
              </>
            )}
          </Notice>
        )}
        {ready ? (
          <div className="flex min-h-12 items-center justify-center gap-2 rounded-xl bg-ok-soft px-3 py-2 text-center text-[0.9375rem] font-semibold text-ok">
            <CircleCheck className="size-4.5 shrink-0" aria-hidden />
            <span className="min-w-0 wrap-anywhere">{t("models.readyAnswered", { name: ready.name })}</span>
          </div>
        ) : models && (
          <Button variant="primary" size="lg" block className="h-auto! min-h-12 py-2 wrap-anywhere whitespace-normal!" disabled={!model || Boolean(work)} onClick={() => void test()}>
            {work === "testing" ? (
              <><Spinner className="shrink-0 text-white" />{t("models.verifying", { name })}</>
            ) : t("models.verifyAndUse", { name: name || t("models.thisModelOption") })}
          </Button>
        )}
      </div>
    </div>
  );
}
