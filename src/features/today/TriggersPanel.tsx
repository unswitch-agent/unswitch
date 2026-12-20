import { calendarWatchApps, hostedWatch, mailWatchApps } from "@shared/trigger-sources";
import { useState } from "react";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { formatAccountLabel } from "@shared/format";
import type { TriggerSummary } from "@shared/types";
import { Button } from "@/design/ui";
import { useTriggers } from "./useTriggers";

export function TriggersPanel({
  triggers,
  onChanged,
}: {
  triggers: readonly TriggerSummary[];
  onChanged: () => void;
}) {
  const { busy, error, createTrigger, setPaused, remove } = useTriggers(onChanged);
  const [name, setName] = useState("");
  const [notePath, setNotePath] = useState("");

  const translate = useT();
  const connections = useApp(s => s.connections);
  const [selected, select] = useState("");
  const options = connections.flatMap(c => {
    if (c.state !== "ready") return [];
    const choices = [true,false].filter(calendar => (calendar ? calendarWatchApps : mailWatchApps).includes(c.app));
    return (c.accounts ?? []).filter(a => a.status === "active" && !!a.connectedAt &&
      (!hostedWatch(c.app) || !!a.composioId)).flatMap(a => choices.map(calendar => ({
      key: JSON.stringify([c.app,a.id,a.connectedAt,calendar]), calendar, app: c.app, account: a,
      label: [c.name, formatAccountLabel(a), translate(calendar ? "watch.moves" : "watch.replies")].join(" · "),
    })));
  });
  const source = options.find(o => o.key === selected);
  const hint = !source ? "note" : source.app === "mac-calendar" ? "macId"
    : source.calendar ? (hostedWatch(source.app) ? "eventId" : "event")
    : source.app === "gmail" ? "threadId" : source.app === "outlook" ? "conversationId" : "mail";
  const help = source?.app === "google-calendar" ? "watch.googleHelp"
    : source?.app === "mac-calendar" ? "watch.macHelp"
    : source?.calendar ? "watch.calendarHelp"
    : source?.app === "gmail" ? "watch.gmailHelp" : source?.app === "outlook" ? "watch.outlookHelp" : "watch.mailHelp";
  return (
    <details className="rounded-2xl border border-line bg-surface p-3 text-sm">
      <summary className="cursor-pointer font-medium text-ink">
        {translate("watch.title")} ({triggers.length})
      </summary>
      <div className="mt-3 space-y-3">
        <p className="text-xs text-muted">
          {translate("watch.desc")}
        </p>
        <form
          className="flex flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (selected && !source) return;
            const target = notePath.trim();
            void createTrigger(name.trim() || target,
              source ? source.calendar ? "calendar-event-moved" : "mail-thread-reply" : "note-changed",
              source ? {
                app: source.app, connectedAt: source.account.connectedAt,
                ...(source.calendar ? {calendarAccountId:source.account.id, calendarEventId:target}
                  : {mailAccountId:source.account.id, mailThreadId:target}),
              } : {notePath:target}).then((ok) => {
              if (ok) {
                setName("");
                setNotePath("");
              }
            });
          }}
        >
          <select aria-label={translate("watch.source")} value={selected} className="w-full min-w-0 rounded-lg border border-line bg-surface-2 p-2"
            onChange={e => { select(e.target.value); setNotePath(""); }}>
            <option value="">{translate("watch.notes")}</option>
            {options.map(o => <option key={o.key} value={o.key}>{o.label}</option>)}
          </select>
          {source && <p className="w-full text-xs text-muted">{translate(help)}</p>}
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={translate("watch.name")}
            className="min-w-[140px] flex-1 rounded-lg border border-line bg-surface-2 px-2.5 py-1.5 text-xs text-ink"
          />
          <input
            type="text"
            value={notePath}
            onChange={(e) => setNotePath(e.target.value)}
            maxLength={512} placeholder={translate(`watch.${hint}`)}
            className="min-w-[180px] flex-1 rounded-lg border border-line bg-surface-2 px-2.5 py-1.5 text-xs text-ink"
          />
          <Button type="submit" size="sm" disabled={busy || !notePath.trim() || (!!selected && !source)}>
            {translate("watch.add")}
          </Button>
        </form>
        {error && <div className="text-xs text-danger">{error}</div>}
        {triggers.length > 0 && (
          <div className="space-y-2">
            {triggers.map((t) => (
              <div key={t.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line p-2.5 text-xs">
                <div className="min-w-0 break-words [overflow-wrap:anywhere]">
                  <div className="font-medium text-ink">{t.name}</div>
                  <div className="text-muted">
                    {t.targetLabel} · {translate(t.paused ? "watch.paused" : "watch.active")} · {t.dailyCount}/{t.maxJobsPerDay} {translate("watch.today")}
                  </div>
                </div>
                <div className="flex gap-1.5">
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => void setPaused(t.id, !t.paused)}>
                    {translate(t.paused ? "job.resume" : "job.pause")}
                  </Button>
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => void remove(t.id, true)}>
                    {translate("watch.delete")}
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </details>
  );
}
