import { AppWindow } from "lucide-react";
import { type FormEvent, useId, useState } from "react";
import { Link, useNavigate } from "react-router";
import { Button, EmptyState, Field, Page, StatusPill, TextArea } from "@/design/ui";
import { tilePath } from "@/features/tiles/savedTiles";
import { useApp } from "@/lib/store";
import { useAppList } from "./useApps";
import { useAppWords } from "./words";

/** Every app the person made, and one box to ask for another. */
export function AppsPage() {
  const words = useAppWords();
  const name = useApp(s => s.plugins.find(plugin => plugin.id === "hosted-apps")?.name ?? "");
  const navigate = useNavigate();
  const field = useId();
  const { made, apps } = useAppList();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);

  const make = async (event: FormEvent) => {
    event.preventDefault();
    if (!text.trim()) return;
    setBusy(true);
    const chat = await useApp.getState().send(null, words("request", { text: text.trim() }));
    setBusy(false);
    if (chat) navigate(`/chat/${chat}`);
  };
  return (
    <Page title={name} description={words("lead")}>
      <form onSubmit={event => void make(event)} className="mb-8 max-w-2xl space-y-3">
        <Field label={words("ask")} htmlFor={field}><TextArea id={field} value={text} rows={3} maxLength={2_000} placeholder={words("example")} onChange={event => setText(event.target.value)} /></Field>
        <Button type="submit" variant="primary" loading={busy} disabled={busy || !text.trim()}>{words("make")}</Button>
      </form>
      {made.length ? (
        <ul className="max-w-2xl divide-y divide-line bg-surface">
          {made.map(tile => {
            const app = apps?.find(item => item.id === tile.id);
            return (
              <li key={tile.id}>
                <Link to={tilePath(tile.id)} className="flex min-h-14 items-center gap-3 px-4 py-3 hover:bg-sunken/60">
                  <AppWindow className="size-5 shrink-0 text-accent" aria-hidden />
                  <span className="min-w-0 flex-1 [overflow-wrap:anywhere]"><span className="block ui-label text-ink">{tile.title}</span>{app && <span className="line-clamp-2 ui-hint text-ink-3">{app.about}</span>}</span>
                  {app?.paused ? <StatusPill>{words("paused")}</StatusPill> : app?.failed && <StatusPill tone="bad">{words("failed")}</StatusPill>}
                </Link>
              </li>
            );
          })}
        </ul>
      ) : <EmptyState icon={<AppWindow className="size-5" aria-hidden />} title={words("none")} />}
    </Page>
  );
}
