import { useEffect, useState } from "react";
import { pinBase, pinIconPath, pinManifestPath, SHARE_PIN } from "@shared/pins";
import type { PinApp } from "@/app/places";
import { phoneWorker } from "@/lib/phone";
import { useApp } from "@/lib/store";
import { deviceOf } from "./device";

/** Chrome and Edge answer in a few hundredths of a second. After this, the person gets the steps instead. */
const LONGEST_WAIT_MS = 1_500;

interface InstallOffer extends Event { prompt: () => Promise<{ outcome: "accepted" | "dismissed" }> }
const isOffer = (event: Event): event is InstallOffer => "prompt" in event && typeof event.prompt === "function";

/** Tells the browser which app this page is, for as long as it is asked to. */
export function useManifest(app: PinApp | null) {
  const manifest = app && pinManifestPath({ ...app, share: deviceOf(navigator).system === "android" }), icon = app && pinIconPath(app.icon, "full");
  useEffect(() => {
    if (!manifest || !icon) return;
    const links = [["manifest", manifest], ["apple-touch-icon", icon]].map(([rel = "", href = ""]) => Object.assign(document.createElement("link"), { rel, href }));
    document.head.append(...links);
    return () => { for (const link of links) link.remove(); };
  }, [manifest, icon]);
}

/** `offer` is the browser's own question, once it is ready to ask it. `waiting` until it is, or until it clearly won't be. */
export function useInstall(app: PinApp | null) {
  const [offer, setOffer] = useState<InstallOffer | null>(null);
  const [waiting, setWaiting] = useState(() => "onbeforeinstallprompt" in window);
  // Listens before the page says which app it is, because the answer comes right after that.
  useEffect(() => {
    const offered = (event: Event) => {
      if (!isOffer(event)) return;
      event.preventDefault();
      setOffer(event);
    };
    window.addEventListener("beforeinstallprompt", offered);
    const timer = window.setTimeout(() => setWaiting(false), LONGEST_WAIT_MS);
    return () => { window.removeEventListener("beforeinstallprompt", offered); window.clearTimeout(timer); };
  }, []);
  useManifest(app);
  /** Each offer can be used once. Without a new one, the steps are there. */
  const install = async (): Promise<boolean> => {
    if (!offer) return false;
    const { outcome } = await offer.prompt();
    setOffer(null);
    setWaiting(false);
    return outcome === "accepted";
  };
  return { ready: !!offer, waiting: waiting && !offer, install };
}

/** On Android the installed app stands in the share menu. A worker takes what is shared, and has to be there before that. */
export function useShareMenu(pin: string | undefined) {
  useEffect(() => {
    if (pin !== SHARE_PIN || deviceOf(navigator).system !== "android" || !("serviceWorker" in navigator)) return;
    // What an earlier window never took would stay on the phone. This window takes its own by the ID in its address.
    if (!useApp.getState().handedId && !window.location.hash.includes("shared=")) void import("@/features/files/shared").then(({ forgetShared }) => forgetShared(""));
    phoneWorker().catch(() => {
      // Without it, the server answers and the window says to share again. The next start tries once more.
    });
  }, [pin]);
}

/** Chrome on Android would otherwise put its offer on top of the page by itself, again for each one. */
export function useHeldOffer() {
  useEffect(() => {
    const hold = (event: Event) => event.preventDefault();
    window.addEventListener("beforeinstallprompt", hold);
    return () => window.removeEventListener("beforeinstallprompt", hold);
  }, []);
}

/** The address bar shows the address of the app while the dialog is open, because that is what every browser pins. */
export function useAppAddress(pin: string) {
  useEffect(() => {
    const { pathname, search } = window.location, home = `${pinBase(pin)}/`;
    window.history.replaceState(window.history.state, "", home);
    return () => { if (window.location.pathname === home) window.history.replaceState(window.history.state, "", pathname + search); };
  }, [pin]);
  useNewWindow(pin);
}

/** Chrome moves this very page into the new app's window. There it starts over as the view that was pinned, on `page` if there is one. */
export function useNewWindow(pin: string | null, page = "/") {
  useEffect(() => {
    if (pin === null) return;
    const alone = window.matchMedia("(display-mode: standalone)");
    if (alone.matches) return;
    const moved = () => { if (alone.matches) window.location.replace(pinBase(pin) + page); };
    alone.addEventListener("change", moved);
    return () => alone.removeEventListener("change", moved);
  }, [pin, page]);
}
