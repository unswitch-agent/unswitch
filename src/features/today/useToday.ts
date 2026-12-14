import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import type { BackgroundGoal, TodayView } from "@shared/types";
import { api, ApiError } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { useFocusReload } from "@/lib/useFocusReload";

export function canReviewGoal(goal: BackgroundGoal, now: number) {
  return ["needs-input", "failed", "waiting", "review"].includes(goal.status) &&
    goal.actionStatus !== "pending" && goal.actionStatus !== "uncertain" && (!goal.deadline || goal.deadline > now);
}

// Only the small status summary lives in the app store. Keep the private feed on its own page.
export function useToday() {
  const t = useT();
  const navigate = useNavigate();
  const revision = useApp((s) => s.today?.revision);
  const [view, setView] = useState<TodayView>();
  const [now, setNow] = useState(Date.now);
  const [problem, setProblem] = useState(false);
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  const editing = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    const tick = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => {
      window.clearInterval(tick);
      mounted.current = false;
      request.current?.abort();
    };
  }, []);
  const reload = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setProblem(false);
    try {
      const snapshot = await api.today(controller.signal);
      if (controller.signal.aborted) return;
      const latest = useApp.getState().today?.revision;
      if (latest !== undefined && snapshot.summary.revision < latest) return;
      setView(snapshot);
      setNow(Date.now());
      if (latest !== snapshot.summary.revision) useApp.getState().set({ today: snapshot.summary });
    } catch {
      if (!controller.signal.aborted) setProblem(true);
    }
  }, []);
  useFocusReload((_, initial) => {
    if (!initial || !view || revision !== view.summary.revision) return reload();
  }, [revision], { onVisibility: true });

  const change = async (submit: () => Promise<TodayView>) => {
    if (editing.current) return false;
    editing.current = true;
    setBusy(true);
    try {
      const result = await submit();
      if (!mounted.current) return false;
      const latest = useApp.getState().today?.revision;
      if (latest === undefined || result.summary.revision >= latest) {
        request.current?.abort();
        setProblem(false);
        setView(result);
        setNow(Date.now());
        useApp.getState().set({ today: result.summary });
      } else {
        void reload();
      }
      if (result.chatId) navigate(`/chat/${result.chatId}`);
      return true;
    } catch (error) {
      if (mounted.current) {
        const stale = error instanceof ApiError && error.status === 409;
        useApp.getState().toast(stale ? t("today.conflict") : t("today.failed"), "bad");
        void reload();
      }
      return false;
    } finally {
      editing.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  return { view, problem, reload, busy, change, now, revision: view?.summary.revision ?? 0 };
}

export type TodayActions = Pick<ReturnType<typeof useToday>, "busy" | "change" | "now" | "revision">;
