import { calendarWatchApps, hostedWatch, mailWatchApps } from "@shared/trigger-sources";
import { useState } from "react";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { formatAccountLabel } from "@shared/format";
import type { TriggerSummary } from "@shared/types";
import { Button, Select } from "@/design/ui";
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
    <details data-hands="" className="border-t border-line pt-4">
      <summary className="today-more">
        {translate("watch.title")}
        <span className="ml-2 text-base font-normal tracking-normal text-ink-3 tabular-nums">{triggers.length}</span>
      </summary>
      <div className="mt-3 space-y-3">
        <p className="text-ink-2">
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
          <Select aria-label={translate("watch.source")} value={selected}
            onChange={chosen => { select(chosen); setNotePath(""); }} className="w-full">
            <option value="">{translate("watch.notes")}</option>
            {options.map(o => <option key={o.key} value={o.key}>{o.label}</option>)}
          </Select>
          {source && <p className="w-full text-sm text-ink-2">{translate(help)}</p>}
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={translate("watch.name")}
            className="input h-11 w-auto! min-w-[140px] flex-1"
          />
          <input
            type="text"
            value={notePath}
            onChange={(e) => setNotePath(e.target.value)}
            maxLength={512} placeholder={translate(`watch.${hint}`)}
            className="input h-11 w-auto! min-w-[180px] flex-1"
          />
          <Button type="submit" className="h-11" disabled={busy || !notePath.trim() || (!!selected && !source)}>
            {translate("watch.add")}
          </Button>
        </form>
        {error && <div className="text-sm text-bad">{error}</div>}
        {triggers.length > 0 && (
          <div className="space-y-2">
            {triggers.map((t) => (
              <div key={t.id} className="flex flex-wrap items-center justify-between gap-2 rounded-sm bg-surface px-4 py-3">
                <div className="min-w-0 break-words [overflow-wrap:anywhere]">
                  <div className="text-lg leading-snug text-ink">{t.name}</div>
                  <div className="text-sm text-ink-2">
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
