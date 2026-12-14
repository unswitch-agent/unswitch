import { useEffect, useRef } from "react";
import { useNavigate } from "react-router";
import { readFlag, readString, STORAGE_KEYS } from "@/lib/storage";
import { refreshBrowserValues, setBrowserValue } from "@/lib/browserData";
import { useApp } from "@/lib/store";
import { useT } from "@/lib/i18n";

export function alertsAvailable() {
  return typeof Notification !== "undefined" && window.isSecureContext && !window.matchMedia("(pointer: coarse)").matches;
}

export function useTodayAlerts() {
  const today = useApp((s) => s.today);
  const t = useT();
  const navigate = useNavigate();
  const previous = useRef(today);
  useEffect(() => {
    const last = previous.current;
    previous.current = today;
    const id = today?.notificationId;
    if (!last?.enabled || !today?.enabled || today.paused || !id || last.notificationId === id ||
      !alertsAvailable() || Notification.permission !== "granted") return;
    // Web Locks serialize tabs. A common tag also replaces older notifications on supporting systems.
    const show = async () => {
      try {
        await refreshBrowserValues();
        if (!readFlag(STORAGE_KEYS.todayAlerts) || useApp.getState().today?.notificationId !== id ||
          readString(STORAGE_KEYS.todayAlertId) === id) return;
        const alert = new Notification(t("today.alertTitle"), { body: t("today.alertBody"), tag: STORAGE_KEYS.todayAlerts });
        alert.onclick = () => {
          alert.close();
          window.focus();
          navigate("/today");
        };
        await setBrowserValue(STORAGE_KEYS.todayAlertId, id);
      } catch {
        // Browser policies may reject notifications at runtime. The in-app badge stays available.
      }
    };
    if (window.navigator.locks) void window.navigator.locks.request(STORAGE_KEYS.todayAlerts, show).catch(show);
    else void show();
  }, [today, navigate, t]);
}
