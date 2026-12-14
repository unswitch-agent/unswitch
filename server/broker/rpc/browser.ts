// Broker RPC handlers for the Hosted Browser (`browser.*` methods).
import { browserSessionChoice, type BrowserSessionGrant } from "../../../shared/browser-navigation.ts";
import type { BrowserAuthority, BrowserMode, BrowserPauseReason } from "../browser-authority.ts";

export interface BrowserRpcContext {
  abort: AbortController;
  emitEvent: (event: unknown) => void;
}

function approvalGrant(raw: unknown): BrowserSessionGrant | undefined {
  if (raw === undefined) return;
  if (!raw || typeof raw !== "object") throw new Error("Invalid browser grant.");
  const { scopeId, origin, revision, choice } = raw as Partial<BrowserSessionGrant>;
  const verified = browserSessionChoice(choice);
  if (!verified || (scopeId !== null && typeof scopeId !== "string") || typeof origin !== "string" ||
      typeof revision !== "number" || !Number.isSafeInteger(revision)) throw new Error("Invalid browser grant.");
  return { scopeId, origin, revision, choice: verified };
}

const VALID_MODES = new Set<BrowserMode>(["agent", "takeover", "paused"]);

export async function dispatchBrowserRpc(
  browser: BrowserAuthority,
  method: string,
  params: Record<string, unknown>,
  ctx: BrowserRpcContext,
): Promise<{ handled: true; result: unknown } | { handled: false }> {
  switch (method) {
    case "browser.cookieSettings":
      return { handled: true, result: browser.cookieSettings() };

    case "browser.current":
      return { handled: true, result: browser.getActiveForChat(String(params.chatId ?? "")) };

    case "browser.status":
      return { handled: true, result: browser.status() };

    case "browser.installImage":
      return { handled: true, result: browser.installImage() };

    case "browser.cancelInstall":
      return { handled: true, result: browser.cancelInstall() };

    case "browser.removeImage":
      return { handled: true, result: await browser.removeImage() };

    case "browser.begin":
      return {
        handled: true,
        result: await browser.begin({
          chatId: String(params.chatId ?? ""),
          savedOrigins: Array.isArray(params.savedOrigins) ? params.savedOrigins.map(String) : [],
          initialOrigin: String(params.initialOrigin ?? ""),
          grant: approvalGrant(params.grant),
          expectedRevision: typeof params.expectedRevision === "number" ? params.expectedRevision : undefined,
          expectedScope: typeof params.expectedScope === "string" || params.expectedScope === null ? params.expectedScope : undefined,
          savedResources: Array.isArray(params.savedResources) ? params.savedResources.map(String) : [],
          controllerSessionId:
            typeof params.controllerSessionId === "string" ? params.controllerSessionId : null,
          signal: ctx.abort.signal,
        }),
      };

    case "browser.setSessionPermission": {
      const { scopeId, controllerSessionId, origin, kind, enabled, revision } = params;
      if (typeof scopeId !== "string" || typeof controllerSessionId !== "string" || typeof enabled !== "boolean" ||
          typeof origin !== "string" || typeof revision !== "number" || (kind !== "resources" && kind !== "actions")) {
        throw new Error("Invalid session permission.");
      }
      return { handled: true, result: browser.setSessionPermission({ scopeId, controllerSessionId, origin, kind, enabled, revision }) };
    }

    case "browser.updateResources":
      browser.updateSavedResources(String(params.origin ?? ""), params.enabled === true);
      return { handled: true, result: true };

    case "browser.setTurnActive":
      browser.setTurnActive(String(params.chatId ?? ""), params.active === true);
      return { handled: true, result: true };

    case "browser.rememberOrigin":
    case "browser.revokeOrigin":
      browser.updateSavedOrigin(String(params.origin ?? ""), method === "browser.rememberOrigin");
      return { handled: true, result: true };

    case "browser.upload":
      if (!Number.isSafeInteger(params.pickerId)) throw new Error("Expected an open file picker.");
      return { handled: true, result: await browser.sendPrivateInput({
        scopeId: String(params.scopeId ?? ""), controllerSessionId: String(params.controllerSessionId ?? ""),
        origin: String(params.origin ?? ""), modeEpoch: Number(params.modeEpoch), docEpoch: Number(params.docEpoch),
        pickerId: Number(params.pickerId), files: Array.isArray(params.files) ? params.files : [],
      }) };

    case "browser.approveOrigin":
      return {
        handled: true,
        result: browser.approveOrigin({
          scopeId: String(params.scopeId ?? ""),
          origin: String(params.origin ?? ""),
          controllerSessionId:
            typeof params.controllerSessionId === "string" ? params.controllerSessionId : null,
        }),
      };

    case "browser.heartbeat":
      return {
        handled: true,
        result: browser.heartbeat({
          scopeId: String(params.scopeId ?? ""),
          controllerSessionId: String(params.controllerSessionId ?? ""),
          visible: params.visible === true,
          requestFrame: params.requestFrame === true,
          ...(Number.isInteger(params.lastFrameSeq) ? { lastFrameSeq: params.lastFrameSeq as number } : {}),
        }),
      };

    case "browser.setMode": {
      const mode = String(params.mode ?? "") as BrowserMode;
      if (!VALID_MODES.has(mode)) throw new Error("Invalid browser supervision mode.");
      return {
        handled: true,
        result: await browser.setMode({
          scopeId: String(params.scopeId ?? ""),
          controllerSessionId: String(params.controllerSessionId ?? ""),
          mode,
          reason: (typeof params.reason === "string" ? params.reason : undefined) as BrowserPauseReason | undefined,
        }),
      };
    }

    case "browser.reload":
    case "browser.navigate": {
      const direction = method === "browser.reload" ? "reload" : params.direction;
      if (direction !== "open" && direction !== "reload" && direction !== "back" && direction !== "forward") {
        throw new Error("Invalid navigation action.");
      }
      return {
        handled: true,
        result: await browser.navigatePage({
          scopeId: String(params.scopeId ?? ""),
          controllerSessionId: String(params.controllerSessionId ?? ""),
          modeEpoch: Number(params.modeEpoch),
          docEpoch: Number(params.docEpoch),
          navigation: direction === "open"
            ? { direction, url: String(params.url ?? ""), approvedOrigin: String(params.approvedOrigin ?? "") }
            : { direction },
        }),
      };
    }

    case "browser.input":
      return {
        handled: true,
        result: await browser.sendTakeoverInput({
          scopeId: String(params.scopeId ?? ""),
          controllerSessionId: String(params.controllerSessionId ?? ""),
          modeEpoch: Number(params.modeEpoch),
          ...(params.docEpoch !== undefined ? { docEpoch: Number(params.docEpoch) } : {}),
          seq: Number(params.seq),
          events: Array.isArray(params.events) ? params.events : [],
        }),
      };

    case "browser.getRef":
      return {
        handled: true,
        result: browser.getRef(String(params.scopeId ?? ""), String(params.ref ?? "")) ?? null,
      };

    case "browser.action":
      return {
        handled: true,
        result: await browser.runAgentAction({
          scopeId: String(params.scopeId ?? ""),
          grant: approvalGrant(params.grant),
          sessionRevision: params.sessionRevision === undefined ? undefined : Number(params.sessionRevision),
          action: params.action as Parameters<BrowserAuthority["runAgentAction"]>[0]["action"],
          signal: ctx.abort.signal,
        }),
      };

    case "browser.subscribe":
      await browser.subscribe({
        scopeId: String(params.scopeId ?? ""),
        controllerSessionId: String(params.controllerSessionId ?? ""),
        signal: ctx.abort.signal,
        send: (evt) => ctx.emitEvent(evt),
      });
      return { handled: true, result: { closed: true } };

    case "browser.stop":
      return {
        handled: true,
        result: await browser.stop(typeof params.scopeId === "string" && params.scopeId ? params.scopeId : undefined),
      };

    case "browser.stopForChat":
      await browser.stopForChat(String(params.chatId ?? ""));
      return { handled: true, result: true };

    default:
      return { handled: false };
  }
}
