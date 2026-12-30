import type { NativeAlerts } from "@shared/alerts";
import { useState } from "react";
import { browserAlerts } from "./alerts";
import { api } from "./api";
import { attempt } from "./store";
import { useFocusReload } from "./useFocusReload";

/** macOS asks in a corner of the screen, so this window keeps the focus while the person answers. It looks for a minute. */
const LOOKS = 60, EVERY_MS = 1_000;

/** What this device allows, and the way to ask for it. On the Mac itself its app comes first, and the browser is what is left. */
export function useAlertPermission() {
  const [mac, setMac] = useState<NativeAlerts>();
  const [browser, setBrowser] = useState(browserAlerts);
  const [asking, setAsking] = useState(false);
  // Coming back from the prompt or from System Settings looks again.
  useFocusReload(active => {
    setBrowser(browserAlerts());
    return api.alerts().then(found => { if (active()) setMac(found.native); }, () => undefined);
  }, []);
  const here: "mac" | "browser" = mac === undefined || mac === "none" ? "browser" : "mac";
  const state = mac === undefined || mac === "none" ? browser : mac;

  const ask = () => attempt(async () => {
    setAsking(true);
    try {
      if (here === "browser") {
        await Notification.requestPermission();
        return setBrowser(browserAlerts());
      }
      await api.orderAlerts("ask");
      for (let looks = 0; looks < LOOKS; looks++) {
        await new Promise(resolve => window.setTimeout(resolve, EVERY_MS));
        const { native } = await api.alerts();
        if (native !== "ask") return setMac(native);
      }
    } finally {
      setAsking(false);
    }
  });
  const openSettings = () => void attempt(() => api.orderAlerts("settings"));
  return { known: mac !== undefined, here, state, asking, ask, openSettings };
}
