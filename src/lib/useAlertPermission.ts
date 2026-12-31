import type { AlertsHere } from "@shared/alerts";
import { useState } from "react";
import { browserAlerts } from "./alerts";
import { api } from "./api";
import { isPhone, phoneState, turnOffPhone, turnOnPhone } from "./phone";
import { attempt } from "./store";
import { useFocusReload } from "./useFocusReload";

/** macOS asks in a corner of the screen, so this window keeps the focus while the person answers. It looks for a minute. */
const LOOKS = 60, EVERY_MS = 1_000;

/** What this device allows, and the way to ask for it. On the Mac itself its app comes first, and the browser is what is left. */
export function useAlertPermission() {
  const [found, setFound] = useState<AlertsHere>();
  const [browser, setBrowser] = useState(browserAlerts);
  const [asking, setAsking] = useState(false);
  // Coming back from the prompt or from System Settings looks again.
  useFocusReload(active => {
    setBrowser(browserAlerts());
    return api.alerts().then(now => { if (active()) setFound(now); }, () => undefined);
  }, []);
  const native = found?.native ?? "none";
  const here = native !== "none" ? "mac" as const : isPhone() ? "phone" as const : "browser" as const;
  const state = native !== "none" ? native : here === "phone" ? phoneState(found?.phone ?? "off") : browser;

  const ask = () => attempt(async () => {
    setAsking(true);
    try {
      if (here === "phone") {
        await turnOnPhone();
        return setFound(await api.alerts());
      }
      if (here === "browser") {
        await Notification.requestPermission();
        return setBrowser(browserAlerts());
      }
      await api.orderAlerts("ask");
      for (let looks = 0; looks < LOOKS; looks++) {
        await new Promise(resolve => window.setTimeout(resolve, EVERY_MS));
        const now = await api.alerts();
        if (now.native !== "ask") return setFound(now);
      }
    } finally {
      setAsking(false);
    }
  });
  /** Only a phone can turn them off here. Computers keep that in the settings of the browser or of macOS. */
  const turnOff = () => attempt(async () => {
    await turnOffPhone();
    setFound(await api.alerts());
  });
  const openSettings = () => void attempt(() => api.orderAlerts("settings"));
  return { known: found !== undefined, here, state, asking, ask, turnOff, openSettings };
}
