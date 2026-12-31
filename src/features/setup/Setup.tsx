import "./setup.css";
import { ResetWarnings } from "@/features/settings/ResetWarnings";
import { starterPrompt } from "./starterJobs";
import { StarterJobStep } from "./StarterJobStep";
import { DisclosureModel } from "@/features/settings/DisclosureModel";
import { SUPPORTED_LOCALES, type Locale } from "@shared/brand";
import { CONNECTION_GROUPS } from "@shared/connection-requirements";
import type { AppId, ModelInfo, SetupStep } from "@shared/types";
import type { VoiceStatus } from "@shared/voice";
import { ArrowLeft, ArrowRight, Check, Globe, Mic, Plus } from "lucide-react";
import { RadioGroup } from "radix-ui";
import { Fragment, type ReactNode, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { AppIcon, Logo, Wordmark } from "@/design/icons";
import { Button, Card, cn, Field, Spinner, StatusPill, Switch, TextInput } from "@/design/ui";
import { ComposioAccount } from "@/features/connections/ComposioAccount";
import { useConnectOrder, WHY_FIRST } from "@/features/connections/useConnectOrder";
import { activeAccountsOf, ConnectionPill, displayAccount, UnavailableAccounts, unavailableHostedAccounts } from "@/features/connections/shared";
import { FolderShare } from "@/features/folders/FolderShare";
import { MeaningSearch } from "@/features/memory/MeaningSearch";
import { ProviderList } from "@/features/models/ProviderList";
import { ProviderSetup } from "@/features/models/ProviderSetup";
import { NotesPreference } from "@/features/notes/NotesPreference";
import { prepareVoice, voiceStatus } from "@/features/voice/voiceApi";
import { VoiceTerms } from "@/features/voice/VoiceTerms";
import { api } from "@/lib/api";
import { type MessageKey, useT } from "@/lib/i18n";
import { PERSONALITY_PRESETS } from "@/lib/personality";
import { useApp } from "@/lib/store";

/** Optional guided steps after connecting a model. Every step can be skipped. */
const GUIDE: { id: SetupStep; labelKey: MessageKey }[] = [
  { id: "personality", labelKey: "setup.step.personality" },
  { id: "start", labelKey: "setup.step.start" },
  { id: "memory", labelKey: "setup.step.memory" },
  { id: "notes", labelKey: "setup.step.notes" },
  { id: "email", labelKey: "setup.step.email" },
  { id: "calendar", labelKey: "setup.step.calendar" },
  { id: "cloud", labelKey: "setup.step.cloud" },
  { id: "folders", labelKey: "setup.step.folders" },
];
const TOTAL = 1 + GUIDE.length;

function Progress({ index, label }: { index: number; label: string }) {
  const t = useT();
  return (
    <div>
      <p className="kicker">{t("setup.stepProgress", { current: index + 1, total: TOTAL, label })}</p>
      <div
        className="mt-2.5 flex gap-1.5"
        role="progressbar"
        aria-valuemin={1}
        aria-valuemax={TOTAL}
        aria-valuenow={index + 1}
        aria-label={t("setup.stepProgressAria", { current: index + 1, total: TOTAL })}
      >
        {Array.from({ length: TOTAL }, (_, i) => (
          <span
            key={i}
            className={cn("h-1.5 flex-1 rounded-md transition-colors duration-300", i <= index ? "bg-accent" : "bg-line")}
            style={i === index ? { opacity: 0.55 } : undefined}
          />
        ))}
      </div>
    </div>
  );
}

function VoicePreloadBar() {
  const t = useT();
  const [status, setStatus] = useState<VoiceStatus | null>(null);
  const [starting, setStarting] = useState(false);

  useEffect(() => {
    let alive = true;
    let timer: number | null = null;

    const poll = async () => {
      try {
        const s = await voiceStatus();
        if (!alive) return;
        setStatus(s);
        if (s.stage === "downloading" || s.stage === "loading") {
          timer = window.setTimeout(() => void poll(), 1200);
        }
      } catch {
        // Ignore transient offline polls during setup.
      }
    };

    // Inspect status only; never download voice models until the user clicks Download.
    void poll();
    return () => {
      alive = false;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, []);

  const startDownload = async () => {
    if (starting) return;
    setStarting(true);
    try {
      const started = await prepareVoice();
      setStatus(started);
      if (started.stage === "downloading" || started.stage === "loading") {
        const check = async () => {
          const s = await voiceStatus().catch(() => null);
          if (!s) return;
          setStatus(s);
          if (s.stage === "downloading" || s.stage === "loading") {
            window.setTimeout(() => void check(), 1200);
          }
        };
        window.setTimeout(() => void check(), 1200);
      }
    } catch {
      // Non-blocking: voice can still be prepared on demand later.
    } finally {
      setStarting(false);
    }
  };

  if (!status) return null;

  const downloading = status.stage === "downloading";
  const loading = status.stage === "loading";
  const ready = status.stage === "ready" || (status.downloaded && status.stage === "idle");
  const needsConsent = !ready && !downloading && !loading && status.stage !== "error";
  const percent = Math.round(status.progress * 100);

  return (
    <div
      role="status"
      aria-live="polite"
      className="mt-3 flex flex-wrap items-center gap-3 rounded-xl bg-surface px-3.5 py-2 text-xs text-ink-2"
    >
      {downloading || loading || starting ? (
        <Spinner className="size-3.5 shrink-0 text-accent" />
      ) : ready ? (
        <Check className="size-3.5 shrink-0 text-ok" strokeWidth={2.5} aria-hidden />
      ) : (
        <Mic className="size-3.5 shrink-0 text-ink-3" aria-hidden />
      )}
      <span className="min-w-0 flex-1 truncate">
        {downloading
          ? t("setup.voice.downloading", { percent })
          : loading
            ? t("setup.voice.warming")
            : ready
              ? t("setup.voice.ready")
              : needsConsent
                ? t("setup.voice.offer")
                : status.error || t("setup.voice.error")}
      </span>
      {downloading && (
        <div
          role="progressbar"
          aria-label={t("setup.voice.downloading", { percent })}
          aria-valuenow={percent}
          aria-valuemin={0}
          aria-valuemax={100}
          className="h-1.5 w-24 shrink-0 overflow-hidden rounded-md bg-sunken"
        >
          <div className="h-full rounded-md bg-accent transition-[width] duration-500" style={{ width: `${Math.max(4, percent)}%` }} />
        </div>
      )}
      {(needsConsent || status.stage === "error") && (
        <button type="button" disabled={starting} onClick={() => void startDownload()} className="font-semibold text-accent hover:underline disabled:opacity-50">
          {status.stage === "error" ? t("common.tryAgain") : t("voice.download")}
        </button>
      )}
      {needsConsent && <VoiceTerms href={status.terms} className="basis-full leading-relaxed" />}
    </div>
  );
}

function Heading({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <>
      <h1 className="page-title text-ink">{title}</h1>
      {children && <p className="mt-3 max-w-xl text-[0.9375rem] leading-relaxed text-ink-2">{children}</p>}
    </>
  );
}

function StyleStep() {
  const t = useT();
  const personality = useApp((s) => s.personality);
  const name = useApp((s) => s.settings.profileName);
  const [draftName, setDraftName] = useState(name);
  const draftNameRef = useRef(draftName);
  const savedNameRef = useRef(name);
  draftNameRef.current = draftName;
  savedNameRef.current = name;

  const commitName = () => {
    const trimmed = draftNameRef.current.trim();
    if (trimmed !== savedNameRef.current) {
      savedNameRef.current = trimmed;
      void useApp.getState().patchSettings({ profileName: trimmed });
    }
  };

  useEffect(() => () => commitName(), []);

  return (
    <div className="animate-rise">
      <Heading title={t("setup.style.title")}>{t("setup.style.lead")}</Heading>

      <RadioGroup.Root
        value={personality.preset}
        onValueChange={(id) => {
          const preset = PERSONALITY_PRESETS.find((p) => p.id === id);
          if (preset) void useApp.getState().savePersonality({ ...personality, preset: preset.id, ...preset.dials });
        }}
        aria-label={t("setup.step.personality")}
        className="mt-7 grid gap-2.5 sm:grid-cols-2"
      >
        {PERSONALITY_PRESETS.map((p) => (
          <RadioGroup.Item
            key={p.id}
            value={p.id}
            className="group rounded-2xl border-2 border-transparent bg-surface p-4 text-left transition-colors hover:border-line-strong data-[state=checked]:border-accent data-[state=checked]:bg-accent-soft"
          >
            <span className="flex items-center justify-between gap-3">
              <span className="font-semibold text-ink">{t(p.nameKey)}</span>
              <span className="grid size-5 shrink-0 place-items-center rounded-full border border-line-strong text-accent-ink group-data-[state=checked]:border-accent group-data-[state=checked]:bg-accent">
                <Check className="size-3 opacity-0 group-data-[state=checked]:opacity-100" strokeWidth={3.5} aria-hidden />
              </span>
            </span>
            <span className="mt-1 block text-[0.875rem] text-ink-2">{t(p.blurbKey)}</span>
            <span className="mt-3 block rounded-xl bg-sunken px-3 py-2 text-[0.875rem] leading-relaxed text-ink-2 group-data-[state=checked]:bg-surface">
              “{t(p.sampleKey)}”
            </span>
          </RadioGroup.Item>
        ))}
      </RadioGroup.Root>

      <div className="mt-6 max-w-sm">
        <Field label={t("setup.style.nameLabel")} htmlFor="setup-name" hint={t("setup.style.nameHint")}>
          <TextInput
            id="setup-name"
            value={draftName}
            maxLength={40}
            autoComplete="given-name"
            onChange={(e) => setDraftName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") commitName();
            }}
            onBlur={commitName}
          />
        </Field>
      </div>
    </div>
  );
}

/** What Unswitch can open on, and how many parts its small picture has (see setup.css). */
const FIRST_SCREENS = [
  { id: "tiles", title: "setup.start.tiles", desc: "setup.start.tilesDesc", parts: 8 },
  { id: "chat", title: "setup.start.chat", desc: "setup.start.chatDesc", parts: 3 },
] as const;

/** Saved as "Open on Start" and "Live tiles" in Settings. Nothing is saved until the person picks the other one, so going past it changes nothing. */
function StartStep() {
  const t = useT();
  const start = useApp((s) => s.settings.start !== false);
  return (
    <div className="animate-rise">
      <Heading title={t("setup.start.title")}>{t("setup.start.lead")}</Heading>

      <RadioGroup.Root
        value={start ? "tiles" : "chat"}
        onValueChange={(id) => {
          const on = id === "tiles";
          void useApp.getState().patchSettings({ start: on, tilesTurn: on });
        }}
        aria-label={t("setup.start.title")}
        className="mt-7 grid gap-2.5 sm:grid-cols-2"
      >
        {FIRST_SCREENS.map(({ id, title, desc, parts }) => (
          <RadioGroup.Item
            key={id}
            value={id}
            aria-labelledby={`first-${id}`}
            aria-describedby={`first-${id}-desc`}
            className="first-screen group rounded-2xl border-2 border-transparent bg-surface p-4 text-left transition-colors hover:border-line-strong data-[state=checked]:border-accent data-[state=checked]:bg-accent-soft"
          >
            <span className="first-picture" data-first={id} aria-hidden>
              {Array.from({ length: parts }, (_, i) => <i key={i} />)}
            </span>
            <span className="min-w-0">
              <span className="flex items-center justify-between gap-3">
                <span id={`first-${id}`} className="font-semibold text-ink">{t(title)}</span>
                <span className="grid size-5 shrink-0 place-items-center rounded-full border border-line-strong text-accent-ink group-data-[state=checked]:border-accent group-data-[state=checked]:bg-accent">
                  <Check className="size-3 opacity-0 group-data-[state=checked]:opacity-100" strokeWidth={3.5} aria-hidden />
                </span>
              </span>
              <span id={`first-${id}-desc`} className="mt-1 block text-[0.875rem] text-ink-2">{t(desc)}</span>
            </span>
          </RadioGroup.Item>
        ))}
      </RadioGroup.Root>
    </div>
  );
}

function MemoryStep() {
  const t = useT();
  const enabled = useApp((s) => s.settings.memoryEnabled);
  return (
    <div className="animate-rise">
      <Heading title={t("setup.memory.title")}>{t("setup.memory.lead")}</Heading>

      <div className="mt-7 rounded-2xl bg-surface">
        <label className="flex cursor-pointer items-center justify-between gap-5 p-4 sm:p-5">
          <span>
            <span className="block font-semibold text-ink">{t("setup.memory.toggleTitle")}</span>
            <span className="mt-0.5 block text-[0.875rem] text-ink-3">{enabled ? t("setup.memory.onDesc") : t("setup.memory.offDesc")}</span>
          </span>
          <Switch checked={enabled} onChange={(v) => void useApp.getState().patchSettings({ memoryEnabled: v })} label={t("setup.memory.toggleTitle")} />
        </label>
        <ul className="space-y-2.5 border-t border-line p-4 text-sm text-ink-2 sm:p-5">
          {(["setup.memory.bullet1", "setup.memory.bullet2", "setup.memory.bullet3"] as MessageKey[]).map((key) => (
            <li key={key} className="flex items-start gap-2.5">
              <Check className="mt-0.5 size-4 shrink-0 text-ok" strokeWidth={2.5} aria-hidden />
              {t(key)}
            </li>
          ))}
        </ul>
      </div>

      {enabled && (
        <div className="mt-3 rounded-2xl bg-surface">
          <MeaningSearch />
        </div>
      )}
    </div>
  );
}

function ConnectStep({ title, lead, apps, note, privateFirst }: { title: string; lead: string; apps: readonly AppId[]; note?: string; /** Lead with what is free and stays between this computer and the account. */ privateFirst?: boolean }) {
  const t = useT();
  const connections = useApp((s) => s.connections);
  const live = useApp((s) => Boolean(s.runtime?.composioConnected));
  const list = useConnectOrder(apps).map((id) => connections.find((c) => c.app === id)).filter((c) => c !== undefined);
  const direct = privateFirst ? list.filter(c => c.connector === "direct") : [];
  const hosted = list.filter(c => !direct.includes(c));
  const recommended = privateFirst && !list.some(c => c.state === "ready") ? direct[0]?.app : undefined;

  return (
    <div className="animate-rise">
      <Heading title={title}>{lead}</Heading>

      {[direct, hosted].map((group, index) => group.length > 0 && <Fragment key={index}>
      {group === hosted && !live && (
        <div className="mt-7">
          <ComposioAccount compact />
        </div>
      )}
      <ul className={cn("grid gap-2.5", group === direct || (live && !direct.length) ? "mt-7" : live ? "mt-2.5" : "mt-4")}>
        {group.map((c) => {
          const ready = c.state === "ready";
          const active = activeAccountsOf(c);
          const unavailable = unavailableHostedAccounts(c);
          const needsRepair = c.state === "needs-attention" || unavailable.length > 0;
          const description = t(c.app === recommended && WHY_FIRST[c.app] || `connections.description.${c.app}`);
          const subtitle = ready
            ? active.length > 0
              ? active.map(displayAccount).join(", ")
              : (c.account ?? description)
            : description;
          return (
            <li key={c.app} className={cn("flex min-w-0 flex-wrap items-center gap-x-4 gap-y-3 rounded-2xl border-2 bg-surface p-4", ready && !needsRepair ? "border-accent" : "border-transparent")}>
              <AppIcon app={c.app} size="lg" />
              <div className="min-w-0 flex-1 basis-48">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="font-semibold text-ink">{c.name}</p>
                  {c.app === recommended && <StatusPill tone="accent" dot={false}>{t("common.recommended")}</StatusPill>}
                  {needsRepair && <ConnectionPill conn={c} />}
                  {c.connector === "direct" && (
                    <span className="rounded-md bg-sunken px-2 py-0.5 text-[0.75rem] font-medium text-ink-3">{t("connections.directBadge")}</span>
                  )}
                </div>
                <p className="mt-0.5 text-[0.875rem] text-ink-3 [overflow-wrap:anywhere]">{subtitle}</p>
                {unavailable.length > 0 && (
                  <div role="status" className="mt-2 rounded-xl bg-warn-soft px-3 py-2 text-ink-2">
                    <UnavailableAccounts accounts={unavailable} />
                  </div>
                )}
              </div>
              {ready && !needsRepair ? (
                <div className="flex flex-wrap items-center gap-2">
                  <StatusPill tone="ok">
                    {active.length > 1 ? t("connections.connectedCount", { count: active.length }) : t("connections.connected")}
                  </StatusPill>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={<Plus className="size-3.5" aria-hidden />}
                    onClick={() => useApp.getState().set({ connectApp: c.app, connectAddAnother: true })}
                  >
                    {t("connections.addAnother")}
                  </Button>
                </div>
              ) : (
                <Button variant={c.app === recommended ? "primary" : c.state === "needs-setup" ? "secondary" : "soft"} onClick={() => useApp.getState().set({ connectApp: c.app, connectAddAnother: false })}>
                  {c.state === "disabled" ? t("common.turnOn") : needsRepair ? t("connections.reconnect") : t("connections.connect")}
                </Button>
              )}
            </li>
          );
        })}
      </ul>
      </Fragment>)}

      <p className="mt-5 text-[0.875rem] leading-relaxed text-ink-3">
        {note ? `${note} ` : ""}
        {live ? t("setup.connect.liveNote") : t("setup.connect.composioNote")}
      </p>
    </div>
  );
}

function FoldersStep() {
  const t = useT();
  return (
    <div className="animate-rise">
      <Heading title={t("setup.folders.title")}>{t("setup.folders.lead")}</Heading>
      <div className="mt-7">
        <FolderShare />
      </div>
    </div>
  );
}

function NotesStep() {
  const t = useT();
  return (
    <div className="animate-rise">
      <Heading title={t("setup.notes.title")}>{t("setup.notes.lead")}</Heading>
      <div className="mt-7">
        <NotesPreference />
      </div>
    </div>
  );
}

export function Setup() {
  const t = useT();
  const locale = useApp(state => state.settings.locale);
  const setup = useApp((s) => s.setup);
  const defaultModel = useApp((s) => s.settings.defaultModel);
  const navigate = useNavigate();
  const [providerId, setProviderId] = useState<string | null>(null);

  const guideIndex = GUIDE.findIndex((g) => g.id === setup.step);
  const phase: "model" | "guide" = !setup.modelReady ? "model" : "guide";
  const current = phase === "guide" ? GUIDE[Math.max(guideIndex, 0)] : null;
  const stepNumber = phase === "model" ? 0 : 1 + Math.max(guideIndex, 0);
  const stepLabel = phase === "model" ? t("setup.step.model") : t(current!.labelKey);

  const save = (patch: Parameters<ReturnType<typeof useApp.getState>["patchSetup"]>[0]) => useApp.getState().patchSetup(patch);

  const ensureNotesInitialized = async () => {
    if (useApp.getState().settings.notes) return;
    try {
      const res = await api.saveNotesConfig({ provider: "builtin" });
      useApp.getState().set({
        settings: res.settings,
        folders: res.folders,
        memories: res.memories,
      });
    } catch {
      // Non-fatal: Built-in Notes still work on demand.
    }
  };

  const finish = async () => {
    await ensureNotesInitialized();
    await save({ completed: true, step: "done", modelReady: true });
    if (setup.starterJob && !useApp.getState().drafts.new) {
      useApp.getState().setDraft("new", starterPrompt(setup.starterJob, Boolean(setup.sampleMode), t));
    }
    navigate("/", { replace: true });
  };

  const modelDone = async (model: ModelInfo) => {
    await useApp.getState().patchSettings({ defaultModel: { provider: model.provider, id: model.id } });
    await save({ modelReady: true, step: "personality", providerId: model.provider });
    setProviderId(null);
  };

  const go = (delta: number) => {
    if (current?.id === "notes" && delta > 0) void ensureNotesInitialized();
    const next = Math.max(guideIndex, 0) + delta;
    if (next >= GUIDE.length) return void finish();
    if (next < 0) return void save({ modelReady: false, step: "model" });
    void save({ step: GUIDE[next].id });
  };

  const last = guideIndex === GUIDE.length - 1;

  return (
    <div className="canvas min-h-dvh">
      <div className="safe-t mx-auto flex min-h-dvh w-full max-w-2xl flex-col px-5 sm:px-8">
        <header className="flex min-h-16 shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 py-2">
          <span className="flex shrink-0 items-center gap-2.5">
            <Logo />
            <Wordmark />
          </span>
          <div className="flex flex-wrap items-center gap-2">
            <label className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface px-2.5 py-1 text-xs font-medium text-ink-2">
              <Globe className="size-3.5 text-ink-3" aria-hidden />
              <select
                aria-label={t("settings.appearance.language")}
                value={locale}
                onChange={(e) => void useApp.getState().patchSettings({ locale: e.target.value as Locale })}
                className="bg-transparent text-xs font-medium text-ink outline-none"
              >
                {SUPPORTED_LOCALES.map((opt) => (
                  <option key={opt.code} value={opt.code}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>
            <button type="button" onClick={() => void finish()} className="rounded-lg px-2 py-1.5 text-sm font-semibold text-ink-2 hover:bg-hover hover:text-ink">
              {t("setup.skip")}
            </button>
          </div>
        </header>

        <div className="mt-2 mb-8 sm:mt-6">
          <Progress index={stepNumber} label={stepLabel} />
        </div>

        <main className="flex-1 pb-8">
          <ResetWarnings />
          {phase === "model" && !providerId && (
            <div className="animate-rise">
              <Heading title={t("setup.model.title")}>{t("setup.model.lead")}</Heading>
              <div className="mt-7">
                <ProviderList onPick={setProviderId} />
              </div>
              {defaultModel && (
                <Button className="mt-4" onClick={() => void save({ modelReady: true, step: "personality" })} icon={<ArrowRight className="size-4" />}>
                  {t("setup.model.keepCurrent")}
                </Button>
              )}
            </div>
          )}

          {phase === "model" && providerId && (
            <div className="animate-rise">
              <Heading title={t("setup.model.almostThere")}>{t("setup.model.verifyLead")}</Heading>
              <div className="mt-7">
                <ProviderSetup providerId={providerId} onBack={() => setProviderId(null)} onDone={modelDone} />
              </div>
            </div>
          )}

          {current?.id === "personality" && <><StyleStep /><VoicePreloadBar /></>}
          {current?.id === "start" && <StartStep />}
          {current?.id === "memory" && <><MemoryStep /><Card className="mt-4"><DisclosureModel /></Card></>}
          {current?.id === "notes" && <NotesStep />}
          {current?.id === "email" && (
            <ConnectStep title={t("setup.email.title")} lead={t("setup.email.lead")} apps={CONNECTION_GROUPS.email} privateFirst />
          )}
          {current?.id === "calendar" && (
            <ConnectStep
              title={t("setup.calendar.title")}
              lead={t("setup.calendar.lead")}
              apps={CONNECTION_GROUPS.calendar}
              privateFirst
              note={t("setup.calendar.note")}
            />
          )}
          {current?.id === "cloud" && (
            <ConnectStep title={t("setup.cloud.title")} lead={t("setup.cloud.lead")} apps={CONNECTION_GROUPS.drive} />
          )}
          {current?.id === "folders" && <FoldersStep />}
          {current?.id === "folders" && (
            <div className="mt-8">
              <StarterJobStep
                selected={setup.starterJob ?? undefined}
                sampleMode={setup.sampleMode}
                onSelect={(starterJob) => void save(starterJob ? { starterJob } : { starterJob: null })}
                onToggleSample={(sampleMode) => void save({ sampleMode })}
              />
            </div>
          )}
        </main>

        {phase === "guide" && (
          <footer className="setup-foot safe-b sticky bottom-0 -mx-5 flex flex-wrap items-center justify-end gap-2 px-5 pt-3 [--safe-b:0.75rem] sm:-mx-8 sm:px-8">
            <Button variant="ghost" icon={<ArrowLeft className="size-4" />} onClick={() => go(-1)}>
              {t("common.back")}
            </Button>
            <span className="flex-1" />
            {!last && (
              <Button variant="ghost" onClick={() => go(1)}>
                {t("common.skip")}
              </Button>
            )}
            <Button variant="primary" onClick={() => go(1)}>
              {last ? t("setup.finish") : t("common.continue")}
            </Button>
          </footer>
        )}
      </div>
    </div>
  );
}
