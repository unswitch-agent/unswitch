// Broker RPC handlers for notifications: the line on which the Mac app waits for them, and the phones that get them.
import { isAlertKind, isAlertPath } from "../../../shared/alerts.ts";
import { isRecord } from "../../../shared/record.ts";
import type { BrowserSessions } from "../browser-sessions.ts";
import { WebPush, type WebPushDeps } from "../web-push.ts";

const text = (value: unknown, max: number) => (typeof value === "string" ? value : "").slice(0, max);

/** Rebuilt from known fields, so that nothing else can be signed for the launcher. */
function readOrders(raw: unknown) {
  const from = isRecord(raw) ? raw : {};
  const alerts = (Array.isArray(from.alerts) ? from.alerts : []).filter(isRecord)
    .filter(item => isAlertPath(item.path) && isAlertKind(item.kind)).slice(0, 20)
    .map(item => ({ id: text(item.id, 80), title: text(item.title, 80), body: text(item.body, 200), path: item.path }));
  return { alerts, ask: from.ask === true, settings: from.settings === true };
}

export class BrokerAlerts {
  /** Messages that were checked and wait for their one answer. */
  private readonly open = new Set<string>();

  private readonly sessions: BrowserSessions;
  private readonly push: WebPush;

  constructor(deps: WebPushDeps) {
    this.sessions = deps.sessions;
    this.push = new WebPush(deps);
  }

  async dispatch(method: string, params: Record<string, unknown>): Promise<{ handled: true; result: unknown } | { handled: false }> {
    switch (method) {
      case "alerts.phone":
        return { handled: true, result: this.push.here(String(params.session ?? "")) };
      case "alerts.tellPhones":
        return { handled: true, result: await this.push.tell(params) };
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
