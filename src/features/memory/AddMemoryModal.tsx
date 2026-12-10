import { ALWAYS_BUDGET, type Memory, type MemoryKind } from "@shared/types";
import { useState } from "react";
import { Button, cn, Field, Modal, Select, Switch, TextArea } from "@/design/ui";
import { api } from "@/lib/api";
import { useLocale, useT } from "@/lib/i18n";
import { attempt, useApp } from "@/lib/store";
import { addDaysIso, MEMORY_KIND_KEY } from "./MemoryRow";

export const alwaysUsed = (memories: Memory[]) =>
  memories.filter((m) => m.always && !m.outdated).reduce((sum, m) => sum + m.text.length, 0);

export function AddMemoryModal({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const t = useT();
  const locale = useLocale();
  const projects = useApp((s) => s.projects);
  const [text, setText] = useState("");
  const [target, setTarget] = useState("personal");
  const [kind, setKind] = useState<MemoryKind>("fact");
  const [always, setAlways] = useState(false);
  const [expiresDate, setExpiresDate] = useState("");
  const [busy, setBusy] = useState(false);
  const room = ALWAYS_BUDGET - useApp((s) => alwaysUsed(s.memories));
  const fits = text.trim().length <= room;
  const effectiveAlways = always && fits;
  const minExpiryDate = addDaysIso(0);
  const maxExpiryDate = addDaysIso(730);

  const save = async () => {
    const clean = text.trim();
    if (!clean) return;
    const personal = target === "personal" || !projects.some((p) => p.id === target);
    setBusy(true);
    const saved = await attempt(() =>
      api.addMemory({
        text: clean,
        scope: personal ? "personal" : "project",
        projectId: personal ? undefined : target,
        kind,
        always: effectiveAlways,
        expiresAt: !effectiveAlways && expiresDate ? expiresDate : undefined,
      }),
    );
    setBusy(false);
    if (!saved) return;
    setText("");
    setTarget("personal");
    setKind("fact");
    setAlways(false);
    setExpiresDate("");
    onOpenChange(false);
    useApp.getState().toast(t("memory.savedToast"), "ok");
  };

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={t("memory.addModal.title")}
      description={t("memory.addModal.desc")}
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={busy}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" type="submit" form="add-memory" loading={busy} disabled={!text.trim()}>
            {t("common.save")}
          </Button>
        </>
      }
    >
      <form
        id="add-memory"
        className="space-y-5"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <Field label={t("memory.addModal.textLabel")} htmlFor="memory-text" hint={t("memory.addModal.textHint")}>
          <TextArea
            id="memory-text"
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={3}
            placeholder={t("memory.addModal.textPlaceholder")}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void save();
            }}
          />
        </Field>
        <div className="grid gap-5 sm:grid-cols-2">
          <Field
            label={t("memory.addModal.scopeLabel")}
            htmlFor="memory-scope"
            hint={target === "personal" ? t("memory.addModal.scopePersonalHint") : t("memory.addModal.scopeProjectHint")}
          >
            <Select id="memory-scope" value={target} onChange={setTarget}>
              <option value="personal">{t("memory.scope.personal")}</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {t("memory.addModal.projectPrefix", { name: p.name })}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={t("memory.addModal.kindLabel")} htmlFor="memory-kind">
            <Select id="memory-kind" value={kind} onChange={(v) => setKind(v as MemoryKind)}>
              {(Object.keys(MEMORY_KIND_KEY) as MemoryKind[]).map((k) => (
                <option key={k} value={k}>
                  {t(MEMORY_KIND_KEY[k])}
                </option>
              ))}
            </Select>
          </Field>
        </div>
        <label className="flex cursor-pointer items-start justify-between gap-5 rounded-2xl border border-line px-4 py-3.5">
          <span>
            <span className="block text-[0.9375rem] font-medium text-ink">{t("memory.row.alwaysKeep")}</span>
            <span className="mt-0.5 block text-[0.8125rem] leading-relaxed text-ink-3">
              {fits
                ? t("memory.addModal.alwaysDesc")
                : t("memory.addModal.alwaysFull", { remaining: Math.max(0, room).toLocaleString(locale) })}
            </span>
          </span>
          <Switch
            checked={effectiveAlways}
            disabled={!fits}
            onChange={(next) => {
              setAlways(next);
              if (next) setExpiresDate("");
            }}
            label={t("memory.row.alwaysKeep")}
          />
        </label>
        <Field
          label={t("memory.addModal.expiryLabel")}
          htmlFor="memory-expiry"
          hint={effectiveAlways ? t("memory.addModal.expiryDisabledAlways") : t("memory.addModal.expiryHint")}
        >
          <div className="flex flex-wrap items-center gap-2">
            <input
              id="memory-expiry"
              type="date"
              value={effectiveAlways ? "" : expiresDate}
              min={minExpiryDate}
              max={maxExpiryDate}
              disabled={effectiveAlways}
              onChange={(e) => setExpiresDate(e.target.value)}
              className="h-10 rounded-xl border border-line bg-surface px-3 text-sm text-ink outline-none transition-colors focus:border-accent disabled:cursor-not-allowed disabled:opacity-50"
            />
            <button
              type="button"
              disabled={effectiveAlways}
              onClick={() => setExpiresDate("")}
              className={cn(
                "h-8 rounded-lg border px-2.5 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                !expiresDate
                  ? "border-accent bg-accent-soft text-accent"
                  : "border-line bg-surface text-ink-2 hover:bg-hover hover:text-ink",
              )}
            >
              {t("memory.row.neverExpires")}
            </button>
            {[7, 30, 90].map((days) => {
              const preset = addDaysIso(days);
              return (
                <button
                  key={days}
                  type="button"
                  disabled={effectiveAlways}
                  onClick={() => setExpiresDate(preset)}
                  className={cn(
                    "h-8 rounded-lg border px-2.5 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                    expiresDate === preset && !effectiveAlways
                      ? "border-accent bg-accent-soft text-accent"
                      : "border-line bg-surface text-ink-2 hover:bg-hover hover:text-ink",
                  )}
                >
                  {t("memory.expiryPresetDays", { days })}
                </button>
              );
            })}
          </div>
        </Field>
      </form>
    </Modal>
  );
}
