import { PanelsTopLeft } from "lucide-react";
import { Link, useInRouterContext, useLocation } from "react-router";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";

function DockLinks({ ids }: { ids: string[] }) {
  const t = useT();
  const { pathname } = useLocation();
  return ids.filter(id => pathname !== `/canvas/${id}`).map(id => (
    <Link key={id} to={`/canvas/${id}`} className="inline-flex min-h-9 items-center gap-1.5 rounded-full border border-line bg-sunken/70 px-3 text-xs font-medium text-ink-2 hover:border-accent/40 hover:bg-accent-soft/60 hover:text-accent pointer-coarse:min-h-11">
      <PanelsTopLeft className="size-3.5 shrink-0" aria-hidden />{t("canvas.openDock")}
    </Link>
  ));
}

export function OpenDockLinks({ ids }: { ids: string[] }) {
  const routed = useInRouterContext();
  const on = useApp(s => s.settings.canvas === true);
  return routed && on && ids.length ? <div className="mt-2 flex flex-wrap gap-1.5"><DockLinks ids={ids} /></div> : null;
}
