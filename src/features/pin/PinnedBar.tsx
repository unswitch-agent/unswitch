import { ChevronLeft } from "lucide-react";
import { Link, useLocation } from "react-router";
import { pinHome } from "@shared/pins";
import { pageAt, usePinApps } from "@/app/places";
import { useT } from "@/lib/i18n";
import "./pin.css";

/** The way back in a window that was pinned as one view. All of Unswitch works there, and this line shows once it is on another page. */
export function PinnedBar({ pin }: { pin: string }) {
  const t = useT();
  const { pathname } = useLocation();
  const appOf = usePinApps();
  const home = pinHome(pin), view = pageAt(home), app = view ? appOf(view) : null;
  // Start is Unswitch itself, and its tabs lead back to it.
  if (!app || view === "start" || pathname === home || pathname.startsWith(`${home}/`)) return null;
  return <div className="pinned-bar"><Link to={home}><ChevronLeft className="size-4 shrink-0" aria-hidden /><span className="truncate">{t("pin.back", { name: app.name })}</span></Link></div>;
}
