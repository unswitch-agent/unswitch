import { useLocation } from "react-router";
import { pinHome } from "@shared/pins";
import { pageAt, usePinApps } from "@/app/places";
import { usePhone } from "@/lib/phone";
import { usePin } from "@/lib/pinned";
import { useApp } from "@/lib/store";
import { useHeldOffer, useManifest, useNewWindow, useShareMenu } from "./useInstall";

/**
 * Tells the browser which app the open page is, so that the browser's own menu pins it as the pin beside the tabs does. A page
 * that says nothing becomes an app called Unswitch that owns every address, and then Android refuses all the others as
 * already installed. So a page that can't be pinned is Start, which is all of Unswitch below an address of its own.
 */
export function PageApp() {
  const { pathname, search } = useLocation();
  const pin = usePin(), appOf = usePinApps(), pinning = useApp(s => s.pinning !== null);
  const view = pageAt(pin ? pinHome(pin) : pathname);
  const app = (view && appOf(view)) ?? (pin ? null : appOf("start"));
  // While a view is being pinned, its dialog says which one. The browser reads that anew and makes the offer to the dialog.
  useManifest(pinning ? null : app);
  useNewWindow(pin || pinning || !app ? null : app.pin, pathname + search);
  useHeldOffer();
  useShareMenu(pin);
  usePhone();
  return null;
}
