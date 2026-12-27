import { isLoopbackHost } from "@shared/http-target";
import type { Connection } from "@shared/types";
import { useEffect, useRef, useState } from "react";
import { ApiError } from "@/lib/api";
import type { MessageKey } from "@/lib/i18n";
import { openSignInTab, safeExternalUrl } from "@/lib/safeUrl";
import { useOAuthPolling } from "./useOAuthPolling";

type Attempt = { id?: string; polling?: boolean };
type Provider<Input> = {
  app: "imap-mail" | "caldav-calendar" | "dropbox";
  failure: MessageKey;
  /** What the person can fix, by the reason code the runtime sends when sign-in cannot start. */
  startFailures?: Record<string, MessageKey>;
  status: () => Promise<{ available: boolean }>;
  begin: (input: Input) => Promise<{ id: string; url: string }>;
  poll: (id: string) => Promise<{ status: "waiting" | "error" | "done"; connection?: Connection }>;
  cancel: (id: string) => Promise<unknown>;
  /** Lets a paired phone or computer finish by pasting the code the provider shows. */
  enterCode?: (id: string, code: string) => Promise<{ accepted: boolean }>;
  validUrl: (url: URL, input: Input) => boolean;
};

function cancel(request: Provider<unknown>["cancel"], attempt: Attempt | null) {
  if (!attempt?.id) return;
  void request(attempt.id).catch(() => {
    // Closed attempts are also expired by the broker.
  });
}

export const isOnHost = () => typeof window !== "undefined" && isLoopbackHost(window.location.hostname);

/** Availability checks must not prompt for permission, enumerate accounts or start sign-in. */
export function useDirectAvailability(selected: boolean, status: Provider<unknown>["status"], timeoutMs?: number, elsewhere = false) {
  const onHost = elsewhere || isOnHost();
  const [availability, setAvailability] = useState<boolean | "failed">();
  const [statusRequest, setStatusRequest] = useState(0);
  const available = onHost && availability !== "failed" ? availability : false;
  useEffect(() => {
    setAvailability(undefined);
    if (!selected || !onHost) return;
    let current = true;
    const finish = (result: boolean | "failed") => {
      if (!current) return;
      current = false;
      clearTimeout(timer);
      setAvailability(result);
    };
    const timer = timeoutMs ? setTimeout(() => finish("failed"), timeoutMs) : undefined;
    void status().then(result => finish(typeof result?.available === "boolean" ? result.available : "failed"), () => finish("failed"));
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [onHost, selected, status, statusRequest, timeoutMs]);
  return { available, onHost, statusFailed: availability === "failed", retryStatus: () => setStatusRequest(n => n + 1) };
}

/** Never publish an authorization link before the selected provider validates all parameters.
 * An attempt belongs to this selection even if the user switches providers while it opens. */
export function useDirectSignIn<Input>(
  selected: boolean,
  onConnected: (connection: Connection) => void,
  onError: (key: MessageKey) => void,
  provider: Provider<Input>,
) {
  const { status, cancel: cancelRequest } = provider;
  const availability = useDirectAvailability(selected, status, provider.app === "imap-mail" ? undefined : 10_000, Boolean(provider.enterCode));
  const { available, onHost } = availability;
  const [opening, setOpening] = useState(false);
  const [url, setUrl] = useState<string>();
  const [checkFailed, setCheckFailed] = useState(false);
  const [code, setCode] = useState<"checking" | "refused" | "unsent" | "accepted">();
  const attempt = useRef<Attempt | null>(null);
  useEffect(() => {
    setOpening(false);
    setUrl(undefined);
    if (!selected || !onHost) return;
    return () => {
      cancel(cancelRequest, attempt.current);
      attempt.current = null;
    };
  }, [onHost, selected, status, cancelRequest]);

  const fail = (key: MessageKey) => {
    cancel(cancelRequest, attempt.current);
    attempt.current = null;
    setOpening(false);
    setUrl(undefined);
    onError(key);
  };

  const start = async (input: Input) => {
    if (!selected || !onHost || !available || attempt.current) return;
    const current: Attempt = {};
    attempt.current = current;
    setOpening(true);
    setCheckFailed(false);
    setCode(undefined);
    try {
      const result = await provider.begin(input);
      if (typeof result.id === "string" && /^[\w-]{1,128}$/.test(result.id)) current.id = result.id;
      if (current !== attempt.current) return cancel(cancelRequest, current);
      const target = safeExternalUrl(result.url);
      if (!target || !current.id || !provider.validUrl(new URL(target), input)) return fail("connectDialog.badUrl");
      setOpening(false);
      setUrl(target);
      openSignInTab(target);
    } catch (err) {
      const code = err instanceof ApiError ? err.code : undefined;
      if (current === attempt.current) fail((code && provider.startFailures?.[code]) || provider.failure);
    }
  };

  const poll = async () => {
    const current = attempt.current;
    if (!current?.id || current.polling) return;
    current.polling = true;
    try {
      const result = await provider.poll(current.id);
      if (current !== attempt.current) return;
      setCheckFailed(false);
      if (result.status === "waiting") return;
      // DirectConnectFlow asks before enabling a re-enrolled account that was turned off.
      const conn = result.connection;
      const off = conn?.state === "disabled" && conn.accounts?.some(account => account.status === "active");
      if (result.status !== "done" || conn?.app !== provider.app || (conn.state !== "ready" && !off)) {
        return fail(provider.failure);
      }
      attempt.current = null;
      setUrl(undefined);
      onConnected(conn);
    } catch (err) {
      if (current !== attempt.current) return;
      if (err instanceof ApiError && err.status >= 400 && err.status < 500) fail(provider.failure);
      else setCheckFailed(true);
    } finally {
      current.polling = false;
    }
  };
  const enterCode = async (text: string) => {
    const current = attempt.current;
    if (!current?.id || !provider.enterCode || code === "checking") return;
    setCode("checking");
    try {
      const { accepted } = await provider.enterCode(current.id, text);
      if (current !== attempt.current) return;
      setCode(accepted ? "accepted" : "refused");
      if (accepted) await poll();
    } catch (err) {
      if (current !== attempt.current) return;
      if (err instanceof ApiError && err.status >= 400 && err.status < 500) return fail(provider.failure);
      setCode("unsent");
    }
  };
  // Signing in on a phone and copying the code back takes longer.
  const needsCode = Boolean(provider.enterCode) && !isOnHost();
  useOAuthPolling({ active: selected && Boolean(url), pollOnFocus: true, onPoll: poll, onTimeout: () => fail("connectDialog.timeout"),
    ...(needsCode ? { timeoutMs: 11 * 60_000 } : {}) });
  return { ...availability, opening, url, checkFailed, start, poll, needsCode, code, enterCode };
}
