import { useState } from "react";
import { TELEBEE_LANGUAGES, TELEBEE_VOICES, type TelebeeContactGroup, type TelebeeLanguage, type TelebeeVoice } from "@shared/telebee";
import { Button, Switch } from "@/design/ui";
import { usePluginStatus } from "@/features/skills/usePluginStatus";
import { apiRequest } from "@/lib/api";
import { useT } from "@/lib/i18n";

const BASE = "/plugins/telebee";
const loadGroups = () => apiRequest<unknown>("GET", BASE + "/groups").then(extractGroups);

function extractGroups(raw: unknown): TelebeeContactGroup[] {
  if (Array.isArray(raw)) return raw as TelebeeContactGroup[];
  if (raw && typeof raw === "object") {
    const rec = raw as Record<string, unknown>;
    if (Array.isArray(rec.groups)) return rec.groups as TelebeeContactGroup[];
    if (Array.isArray(rec.data)) return rec.data as TelebeeContactGroup[];
  }
  return [];
}

function splitLines(value: string): string[] {
  return value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(0, 8);
}

export function TelebeeGroupsPanel({ disabled }: { disabled: boolean }) {
  const t = useT();
  const [selectedId, setSelectedId] = useState<string>("");
  const [assistantName, setAssistantName] = useState("");
  const [greeting, setGreeting] = useState("");
  const [task, setTask] = useState("");
  const [allowText, setAllowText] = useState("");
  const [limitsText, setLimitsText] = useState("");
  const [loopInOn, setLoopInOn] = useState(false);
  const [loopInWhenText, setLoopInWhenText] = useState("");
  const [knowledgeBase, setKnowledgeBase] = useState("");
  const [voice, setVoice] = useState<TelebeeVoice>("sarah");
  const [language, setLanguage] = useState<TelebeeLanguage>("en");
  const [lookups, setLookups] = useState(true);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<string>();
  const [error, setError] = useState<string>();

  const loadIntoForm = (g: TelebeeContactGroup | undefined) => {
    if (!g) return;
    setSelectedId(g.id);
    setAssistantName(g.assistant_name ?? "");
    setGreeting(g.greeting ?? "");
    setTask(g.task ?? "");
    setAllowText((g.allow ?? []).join("\n"));
    setLimitsText((g.limits ?? []).join("\n"));
    setLoopInOn(Boolean(g.loop_in?.incoming_calls));
    setLoopInWhenText((g.loop_in?.when ?? []).join("\n"));
    setKnowledgeBase(g.knowledge_base ?? "");
    setVoice(g.voice ?? "sarah");
    setLanguage(g.language ?? "en");
    setLookups(g.lookups !== false);
  };

  const { status: loadedGroups, fallback } = usePluginStatus(
    loadGroups,
    [BASE],
    (list) => {
      if (!selectedId) loadIntoForm(list.find((g) => g.name.toLowerCase() === "everyone else") ?? list[0]);
    },
  );
  const groups = loadedGroups ?? [];

  const selected = groups.find((g) => g.id === selectedId);
  const isPassthrough = Boolean(selected?.is_passthrough || selected?.name.toLowerCase() === "passthrough");
  const isOwner = Boolean(selected?.is_owner || selected?.name.toLowerCase() === "owner");

  const save = async () => {
    if (!selected || isPassthrough) return;
    setSaving(true);
    setError(undefined);
    setMsg(undefined);
    try {
      const payload: Record<string, unknown> = {
        assistant_name: assistantName.trim() || "Alex",
        greeting: greeting.trim(),
        task: task.trim(),
        allow: splitLines(allowText),
        limits: splitLines(limitsText),
        knowledge_base: knowledgeBase.trim() || null,
        voice,
        language,
        lookups,
        ...(!isOwner ? {
          loop_in: {
            incoming_calls: loopInOn,
            ...(loopInOn ? { when: splitLines(loopInWhenText) } : {}),
          },
        } : {}),
      };
      await apiRequest<unknown>("PATCH", `${BASE}/groups/${encodeURIComponent(selected.id)}`, payload);
      setMsg(t("common.saved"));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("common.actionFailed"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="space-y-3 border-t border-line pt-3">
      <div className="space-y-0.5">
        <h4 className="ui-heading text-ink">{t("telebee.groups.title")}</h4>
        <p className="ui-hint text-ink-2">{t("telebee.groups.hint")}</p>
      </div>

      {fallback ? (
        fallback
      ) : groups.length === 0 ? (
        <p className="text-xs text-ink-3">{t("telebee.groups.empty")}</p>
      ) : (
        <div className="space-y-2.5">
          <label className="block space-y-1 text-xs font-medium text-ink">
            <span>{t("telebee.groups.select")}</span>
            <select
              value={selectedId}
              onChange={(e) => {
                setMsg(undefined);
                setError(undefined);
                loadIntoForm(groups.find((g) => g.id === e.target.value));
              }}
              className="w-full rounded-lg border border-line-strong bg-surface px-2.5 py-1.5 text-sm text-ink"
            >
              {groups.map((g) => (
                <option key={g.id} value={g.id}>{g.name}</option>
              ))}
            </select>
          </label>

          {isPassthrough ? (
            <p className="rounded-xl bg-sunken/50 px-3 py-2 text-xs text-ink-2">{t("telebee.groups.passthroughNote")}</p>
          ) : (
            <div className="space-y-2">
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                <label className="space-y-1 text-xs text-ink">
                  <span>{t("telebee.groups.assistantName")}</span>
                  <input
                    value={assistantName}
                    maxLength={60}
                    onChange={(e) => setAssistantName(e.target.value)}
                    className="w-full rounded-lg border border-line-strong bg-surface px-2.5 py-1.5 text-sm text-ink"
                  />
                </label>
                <label className="space-y-1 text-xs text-ink">
                  <span>{t("telebee.groups.voice")}</span>
                  <select
                    value={voice}
                    onChange={(e) => setVoice(e.target.value as TelebeeVoice)}
                    className="w-full rounded-lg border border-line-strong bg-surface px-2.5 py-1.5 text-sm text-ink"
                  >
                    {TELEBEE_VOICES.map((v) => <option key={v} value={v}>{v}</option>)}
                  </select>
                </label>
                <label className="space-y-1 text-xs text-ink">
                  <span>{t("telebee.groups.language")}</span>
                  <select
                    value={language}
                    onChange={(e) => setLanguage(e.target.value as TelebeeLanguage)}
                    className="w-full rounded-lg border border-line-strong bg-surface px-2.5 py-1.5 text-sm text-ink"
                  >
                    {TELEBEE_LANGUAGES.map((l) => <option key={l} value={l}>{l}</option>)}
                  </select>
                </label>
              </div>

              <label className="block space-y-1 text-xs text-ink">
                <span>{t("telebee.groups.greeting")}</span>
                <input
                  value={greeting}
                  maxLength={500}
                  onChange={(e) => setGreeting(e.target.value)}
                  className="w-full rounded-lg border border-line-strong bg-surface px-2.5 py-1.5 text-sm text-ink"
                />
              </label>

              <label className="block space-y-1 text-xs text-ink">
                <span>{t("telebee.groups.task")}</span>
                <textarea
                  rows={3}
                  value={task}
                  maxLength={4000}
                  onChange={(e) => setTask(e.target.value)}
                  className="w-full rounded-lg border border-line-strong bg-surface px-2.5 py-1.5 text-sm text-ink"
                />
              </label>

              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <label className="space-y-1 text-xs text-ink">
                  <span>{t("telebee.groups.allow")}</span>
                  <textarea
                    rows={2}
                    value={allowText}
                    onChange={(e) => setAllowText(e.target.value)}
                    className="w-full rounded-lg border border-line-strong bg-surface px-2.5 py-1.5 text-xs text-ink"
                  />
                </label>
                <label className="space-y-1 text-xs text-ink">
                  <span>{t("telebee.groups.limits")}</span>
                  <textarea
                    rows={2}
                    value={limitsText}
                    onChange={(e) => setLimitsText(e.target.value)}
                    className="w-full rounded-lg border border-line-strong bg-surface px-2.5 py-1.5 text-xs text-ink"
                  />
                </label>
              </div>

              {!isOwner && (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-ink">{t("telebee.groups.loopIn")}</span>
                    <Switch checked={loopInOn} label={t("telebee.groups.loopIn")} disabled={disabled || saving} onChange={() => setLoopInOn((v) => !v)} />
                  </div>
                  {loopInOn && (
                    <textarea
                      rows={2}
                      value={loopInWhenText}
                      placeholder={t("telebee.groups.loopInWhen")}
                      onChange={(e) => setLoopInWhenText(e.target.value)}
                      className="w-full rounded-lg border border-line-strong bg-surface px-2.5 py-1.5 text-xs text-ink"
                    />
                  )}
                </div>
              )}

              <label className="block space-y-1 text-xs text-ink">
                <span>{t("telebee.groups.knowledgeBase")}</span>
                <textarea
                  rows={2}
                  value={knowledgeBase}
                  maxLength={20000}
                  onChange={(e) => setKnowledgeBase(e.target.value)}
                  className="w-full rounded-lg border border-line-strong bg-surface px-2.5 py-1.5 text-xs text-ink"
                />
              </label>

              <div className="flex items-center justify-between gap-2">
                <span className="text-xs text-ink">{t("telebee.groups.lookups")}</span>
                <Switch checked={lookups} label={t("telebee.groups.lookups")} disabled={disabled || saving} onChange={() => setLookups((v) => !v)} />
              </div>

              <div className="flex flex-wrap items-center gap-2 pt-1">
                <Button disabled={disabled || saving} loading={saving} onClick={() => void save()}>
                  {t("telebee.groups.save")}
                </Button>
                {msg && <span className="text-xs text-good">{msg}</span>}
              </div>
            </div>
          )}
        </div>
      )}
      {error && <p role="alert" className="text-xs text-bad">{error}</p>}
    </section>
  );
}
