// Reusable memory row component shared by MemoryPage and ProjectPage.

import { todayIsoDate } from "@shared/health-dates";
import type { Memory, MemoryKind } from "@shared/types";
import { CalendarClock, CircleCheck, Clock, Ellipsis, Infinity as InfinityIcon, Pencil, Pin, PinOff, Trash2 } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router";
import { Button, cn, IconButton, Menu, MenuItem, MenuSeparator, StatusPill, TextArea } from "@/design/ui";
import { api } from "@/lib/api";
import { shortDate } from "@/lib/format";
import { type MessageKey, useLocale, useT } from "@/lib/i18n";
import { attempt, useApp } from "@/lib/store";

export const MEMORY_KIND_KEY: Record<MemoryKind, MessageKey> = {
  preference: "memory.kind.preference",
  fact: "memory.kind.fact",
  decision: "memory.kind.decision",
  task: "memory.kind.task",
  procedure: "memory.kind.procedure",
};

export function toLocalDateInput(ts: number): string {
  return todayIsoDate(new Date(ts));
}

export function addDaysIso(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return toLocalDateInput(d.getTime());
}

export function MemoryRow({ memory, chatExists }: { memory: Memory; chatExists: boolean }) {
  const t = useT();
  const locale = useLocale();
  const replacement = useApp((s) => (memory.supersededBy ? s.memories.find((m) => m.id === memory.supersededBy) : undefined));
  const [mode, setMode] = useState<"view" | "edit" | "expiry" | "forget">("view");
  const [draft, setDraft] = useState(memory.text);
  const [expiryDate, setExpiryDate] = useState(() =>
    typeof memory.expiresAt === "number" ? toLocalDateInput(memory.expiresAt) : addDaysIso(30),
  );
  const [busy, setBusy] = useState(false);
  const editor = useRef<HTMLTextAreaElement>(null);
  const expiryInputId = useId();

  useEffect(() => {
    if (mode !== "edit") return;
    const timer = setTimeout(() => {
      const el = editor.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    }, 40);
    return () => clearTimeout(timer);
  }, [mode]);

  const saveEdit = async () => {
    const text = draft.trim();
    if (!text || text === memory.text) {
      setMode("view");
      return;
    }
    setBusy(true);
    const saved = await attempt(() => api.patchMemory(memory.id, { text }));
    setBusy(false);
    if (saved) setMode("view");
  };

  const saveExpiry = async (nextExpiry: string | null) => {
    setBusy(true);
    const patch =
      nextExpiry === null
        ? { expiresAt: null }
        : memory.always
          ? { always: false, expiresAt: nextExpiry }
          : { expiresAt: nextExpiry };
    const saved = await attempt(() => api.patchMemory(memory.id, patch));
    setBusy(false);
    if (saved) setMode("view");
  };

  const forget = async () => {
    setBusy(true);
    const done = await attempt(() => api.deleteMemory(memory.id));
    if (!done) {
      setBusy(false);
      setMode("view");
    }
  };

  if (mode === "edit") {
    return (
      <div className="px-4 py-4 sm:px-5">
        <TextArea
          ref={editor}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          aria-label={t("memory.row.editAria")}
          rows={3}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.stopPropagation();
              setMode("view");
            }
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void saveEdit();
          }}
        />
        <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
          <Button variant="ghost" onClick={() => setMode("view")} disabled={busy}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" onClick={() => void saveEdit()} loading={busy} disabled={!draft.trim()}>
            {t("common.save")}
          </Button>
        </div>
      </div>
    );
  }

  const stated = memory.origin === "stated";
  const hasExpiry = typeof memory.expiresAt === "number";
  const wasEdited = memory.updatedAt - memory.createdAt > 60_000;
  const minExpiryDate = addDaysIso(0);
  const maxExpiryDate = addDaysIso(730);

  return (
    <div className="px-4 py-4 sm:px-5">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1 pt-1">
          <p className={cn("text-[0.9375rem] leading-relaxed", memory.outdated ? "text-ink-3" : "text-ink")}>{memory.text}</p>
          <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1.5 text-[0.8125rem] text-ink-3">
            {memory.outdated && <StatusPill tone="warn">{t("memory.row.outOfDate")}</StatusPill>}
            {!memory.outdated && hasExpiry && (
              <span className="inline-flex items-center gap-1 rounded-full bg-warn-soft px-2 py-0.5 text-xs font-medium text-warn">
                <CalendarClock className="size-3 shrink-0" aria-hidden />
                {t("memory.row.expiresOn", { date: shortDate(memory.expiresAt!, locale) })}
              </span>
            )}
            {!memory.outdated && !hasExpiry && (
              <span className="inline-flex items-center gap-1 rounded-full bg-sunken px-2 py-0.5 text-xs font-medium text-ink-2">
                <InfinityIcon className="size-3 shrink-0 text-ink-3" aria-hidden />
                {t("memory.row.neverExpires")}
              </span>
            )}
            <StatusPill tone={stated ? "neutral" : "accent"} dot={false}>
              {stated ? t("memory.row.youSaid") : t("memory.row.inferred")}
            </StatusPill>
            <span>{t(MEMORY_KIND_KEY[memory.kind])}</span>
            <span aria-hidden>·</span>
            {memory.via === "noticed" && (
              <>
                <span>{t("memory.row.notedAuto")}</span>
                <span aria-hidden>·</span>
              </>
            )}
            {memory.via === "suggested" && (
              <>
                <span>{t("memory.row.fromSuggestion")}</span>
                <span aria-hidden>·</span>
              </>
            )}
            {chatExists && memory.sourceChatId ? (
              <Link to={`/chat/${memory.sourceChatId}`} className="underline decoration-line-strong underline-offset-2 hover:text-ink">
                {memory.sourceLabel}
              </Link>
            ) : (
              <span>{memory.sourceLabel}</span>
            )}
            <span aria-hidden>·</span>
            <time dateTime={new Date(memory.updatedAt).toISOString()}>
              {t(wasEdited ? "memory.row.updatedOn" : "memory.row.savedOn", { date: shortDate(memory.updatedAt, locale) })}
            </time>
          </div>
          {memory.outdated && (
            <p className="mt-2 text-[0.8125rem] text-ink-3">
              {memory.expiredAutomatically && typeof memory.expiresAt === "number"
                ? t("memory.row.expiredNote", { date: shortDate(memory.expiresAt, locale) })
                : t("memory.row.outdatedNote")}
              {replacement && t("memory.row.replacedBy", { text: replacement.text })}
            </p>
          )}
          {memory.history && memory.history.length > 0 && (
            <details className="mt-2 text-[0.8125rem] text-ink-3">
              <summary className="cursor-pointer hover:text-ink-2">{t("memory.row.earlierWording", { count: memory.history.length })}</summary>
              <ul className="mt-1.5 space-y-1 border-l-2 border-line pl-3">
                {memory.history.map((h) => (
                  <li key={h.at}>
                    {h.text} <span className="text-ink-3">· {shortDate(h.at, locale)}</span>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
        <Menu
          align="end"
          trigger={
            <IconButton label={t("memory.row.actionsAria")} size="lg" tip={false} className="-mr-2">
              <Ellipsis className="size-4.5" aria-hidden />
            </IconButton>
          }
        >
          <MenuItem
            icon={<Pencil className="size-4" aria-hidden />}
            onSelect={() => {
              setDraft(memory.text);
              setMode("edit");
            }}
          >
            {t("common.edit")}
          </MenuItem>
          {!memory.outdated && (
            <MenuItem
              icon={memory.always ? <PinOff className="size-4" aria-hidden /> : <Pin className="size-4" aria-hidden />}
              onSelect={() => void attempt(() => api.patchMemory(memory.id, { always: !memory.always }))}
            >
              {memory.always ? t("memory.row.onlyRelevant") : t("memory.row.alwaysKeep")}
            </MenuItem>
          )}
          {!memory.outdated && (
            <MenuItem
              icon={<CalendarClock className="size-4" aria-hidden />}
              onSelect={() => {
                setExpiryDate(hasExpiry ? toLocalDateInput(memory.expiresAt!) : addDaysIso(30));
                setMode("expiry");
              }}
            >
              {hasExpiry ? t("memory.row.changeExpiry") : t("memory.row.setExpiry")}
            </MenuItem>
          )}
          {!memory.outdated && hasExpiry && (
            <MenuItem
              icon={<CircleCheck className="size-4" aria-hidden />}
              onSelect={() => void attempt(() => api.patchMemory(memory.id, { expiresAt: null }))}
            >
              {t("memory.row.keepPermanently")}
            </MenuItem>
          )}
          <MenuItem
            icon={memory.outdated ? <CircleCheck className="size-4" aria-hidden /> : <Clock className="size-4" aria-hidden />}
            onSelect={() => void attempt(() => api.patchMemory(memory.id, { outdated: !memory.outdated }))}
          >
            {memory.outdated ? t("memory.row.markCurrent") : t("memory.row.markOutdated")}
          </MenuItem>
          <MenuSeparator />
          <MenuItem danger icon={<Trash2 className="size-4" aria-hidden />} onSelect={() => setMode("forget")}>
            {t("memory.row.forget")}
          </MenuItem>
        </Menu>
      </div>

      {mode === "expiry" && (
        <div role="group" aria-label={t("memory.row.expiryAria")} className="mt-3 rounded-xl border border-line bg-sunken/60 px-3.5 py-3">
          <label htmlFor={expiryInputId} className="block text-sm font-semibold text-ink">
            {hasExpiry ? t("memory.row.changeExpiry") : t("memory.row.setExpiry")}
          </label>
          <p className="mt-0.5 text-xs text-ink-3">
            {memory.always ? t("memory.row.expiryAlwaysNote") : t("memory.row.expiryHint")}
          </p>
          <div className="mt-2.5 flex flex-wrap items-center gap-2">
            <input
              id={expiryInputId}
              type="date"
              value={expiryDate}
              min={minExpiryDate}
              max={maxExpiryDate}
              onChange={(e) => setExpiryDate(e.target.value)}
              className="h-9 rounded-xl border border-line bg-surface px-3 text-sm text-ink outline-none transition-colors focus:border-accent"
            />
            {[7, 30, 90].map((days) => {
              const preset = addDaysIso(days);
              return (
                <button
                  key={days}
                  type="button"
                  onClick={() => setExpiryDate(preset)}
                  className={cn(
                    "h-8 rounded-lg border px-2.5 text-xs font-medium transition-colors",
                    expiryDate === preset
                      ? "border-accent bg-accent-soft text-accent"
                      : "border-line bg-surface text-ink-2 hover:bg-hover hover:text-ink",
                  )}
                >
                  {t("memory.expiryPresetDays", { days })}
                </button>
              );
            })}
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button variant="primary" size="sm" onClick={() => void saveExpiry(expiryDate)} loading={busy} disabled={!expiryDate}>
              {t("memory.row.saveExpiry")}
            </Button>
            {hasExpiry && (
              <Button variant="secondary" size="sm" onClick={() => void saveExpiry(null)} disabled={busy}>
                {t("memory.row.keepPermanently")}
              </Button>
            )}
            <Button variant="ghost" size="sm" onClick={() => setMode("view")} disabled={busy}>
              {t("common.cancel")}
            </Button>
          </div>
        </div>
      )}

      {mode === "forget" && (
        <div role="group" aria-label={t("memory.row.forgetAria")} className="mt-3 rounded-xl bg-bad-soft px-3.5 py-3">
          <p className="text-sm font-semibold text-bad">{t("memory.row.forgetTitle")}</p>
          <p className="mt-0.5 text-sm text-ink-2">{t("memory.row.forgetBody")}</p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button variant="danger" onClick={() => void forget()} loading={busy} autoFocus>
              {t("memory.row.forget")}
            </Button>
            <Button variant="ghost" onClick={() => setMode("view")} disabled={busy}>
              {t("common.keepIt")}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
