// Broker RPC handlers for the line on which the Mac app waits for notifications.
import { ALERT_KINDS, isAlertPath } from "../../../shared/alerts.ts";
import { isRecord } from "../../../shared/record.ts";
import type { BrowserSessions } from "../browser-sessions.ts";

const text = (value: unknown, max: number) => (typeof value === "string" ? value : "").slice(0, max);

/** Rebuilt from known fields, so that nothing else can be signed for the launcher. */
function readOrders(raw: unknown) {
  const from = isRecord(raw) ? raw : {};
  const alerts = (Array.isArray(from.alerts) ? from.alerts : []).filter(isRecord)
    .filter(item => isAlertPath(item.path) && ALERT_KINDS.some(kind => kind === item.kind)).slice(0, 20)
    .map(item => ({ id: text(item.id, 80), title: text(item.title, 80), body: text(item.body, 200), path: item.path }));
  return { alerts, ask: from.ask === true, settings: from.settings === true };
}

export class BrokerAlerts {
  /** Messages that were checked and wait for their one answer. */
  private readonly open = new Set<string>();

  constructor(private readonly sessions: BrowserSessions) {}

  dispatch(method: string, params: Record<string, unknown>): { handled: true; result: unknown } | { handled: false } {
    switch (method) {
      case "alerts.verify": {
        const auth = this.sessions.verifyLauncherMessage("alerts", String(params.nonce ?? ""), String(params.proof ?? ""), String(params.body ?? ""));
        if (!auth.ok) return { handled: true, result: auth };
        this.open.add(auth.nonce);
        // One waits at a time. The rest are from connections that ended.
        for (const old of this.open) { if (this.open.size <= 8) break; this.open.delete(old); }
        return { handled: true, result: { ok: true } };
      }
      case "alerts.answer": {
        const nonce = String(params.nonce ?? "").trim().toLowerCase();
        if (!this.open.delete(nonce)) return { handled: true, result: { ok: false, status: 401, error: "Unknown launcher message." } };
        const answer = JSON.stringify(readOrders(params.orders));
        return { handled: true, result: { ok: true, answer, proof: this.sessions.signLauncherAnswer("alerts", nonce, answer) } };
      }
      default:
        return { handled: false };
    }
  }
}
