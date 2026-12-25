import { LayoutGrid } from "lucide-react";
import { Suspense, useState } from "react";
import { Link, useInRouterContext } from "react-router";
import type { ChatMessage } from "@shared/types";
import { lazyImport, OverlayErrorBoundary } from "@/design/ErrorBoundary";
import { cn, IconButton } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";

const KeepDialog = lazyImport(() => import("./KeepDialog"), m => m.KeepDialog);
const LINK = "inline-flex min-h-9 items-center gap-1.5 text-[0.875rem] font-medium text-ink-2 hover:text-accent pointer-coarse:min-h-11";

/** Turns a chart, a recording, a file or an answer into a tile. Approvals never have this button. */
export function KeepOnStart({ message, artifactId }: { message: ChatMessage; artifactId?: string }) {
  const t = useT();
  const routed = useInRouterContext();
  const [open, setOpen] = useState(false);
  const on = useApp(s => s.settings.start !== false);
  const exists = useApp(s => !artifactId || s.artifacts.some(item => item.id === artifactId));
  const kept = useApp(s => artifactId ? s.tiles.find(tile => tile.artifactId === artifactId)?.id : undefined);
  if (!routed || !on || !exists) return null;
  if (kept) return <Link to={`/tile/${kept}`} className={LINK}><LayoutGrid className="size-3.5" aria-hidden />{t("tile.keep.open")}</Link>;
  const show = () => setOpen(true);
  return (
    <>
      {artifactId
        ? <button type="button" onClick={show} className={cn(LINK, "-mt-1 mb-2")}><LayoutGrid className="size-3.5" aria-hidden />{t("tile.keep")}</button>
        : <IconButton label={t("tile.keep")} size="sm" onClick={show}><LayoutGrid className="size-4" /></IconButton>}
      {open && <OverlayErrorBoundary onError={() => setOpen(false)}><Suspense fallback={null}><KeepDialog message={message} artifactId={artifactId} onClose={() => setOpen(false)} /></Suspense></OverlayErrorBoundary>}
    </>
  );
}

/** Goes to a tile the assistant just made or changed in this reply. */
export function OpenTileLinks({ message }: { message: ChatMessage }) {
  const t = useT();
  const routed = useInRouterContext();
  const tiles = useApp(s => s.tiles);
  const saved = new Set((message.parts ?? []).flatMap(part => part.type === "activity" && part.status === "done" && part.tileId ? [part.tileId] : []));
  const shown = tiles.filter(tile => saved.has(tile.id));
  if (!routed || !shown.length) return null;
  return (
    <div className="mt-2 flex flex-wrap gap-1.5">
      {shown.map(({ id, title }) => (
        <Link key={id} to={`/tile/${id}`} className="inline-flex min-h-9 max-w-full items-center gap-1.5 rounded-md bg-sunken px-3 text-xs font-medium text-ink-2 hover:bg-accent-soft/60 hover:text-accent pointer-coarse:min-h-11">
          <LayoutGrid className="size-3.5 shrink-0" aria-hidden /><span className="truncate">{title ? t("tile.openNamed", { name: title }) : t("tile.keep.open")}</span>
        </Link>
      ))}
    </div>
  );
}
