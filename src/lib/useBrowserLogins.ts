import { useEffect, useState } from "react";
import type { BrowserLoginInfo } from "@shared/browser-navigation";
import { apiRequest } from "./api";

function useBrowserSettings<T>(path: string) {
  const [revision, setRevision] = useState(0);
  const [data, setData] = useState<T>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    setData(undefined);
    void apiRequest<T>("GET", path, undefined, controller.signal)
      .then(result => { if (!controller.signal.aborted) setData(result); })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [path, revision]);
  return { data, failed, reload: () => setRevision(n => n + 1) };
}

export function useBrowserLogins() {
  const { data, failed, reload } = useBrowserSettings<{ logins: BrowserLoginInfo[] }>("/settings/browser-logins");
  return { rows: data?.logins, failed, reload };
}

export function useBrowserCookies() {
  return useBrowserSettings<{ sites: string[]; scopeId: string | null }>("/settings/browser-cookies");
}
