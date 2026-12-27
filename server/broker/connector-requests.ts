import { randomUUID } from "node:crypto";
import { isRecord } from "../../shared/record.ts";
import { MAX_BROKER_FRAME_BYTES } from "./protocol.ts";

/** Provider operations. Connection setup and credential management have their own typed routes. */
export function isConnectorRequest(method: string, params: Record<string, unknown>): boolean {
  switch (method) {
    case "composio.readAttachment": case "composio.callTool": case "composio.transferBegin": case "composio.transferStep": case "direct.mailOp": return true;
    case "direct.macCalendarOp": case "direct.dropboxOp": case "direct.discoverCalDav": case "direct.caldavOp": return true;
    case "telegram.poll": case "telegram.reply": case "slackChannel.reply": return true;
    case "openbudget.callTool": return true;
    case "shop.callTool": return true;
    case "telebee.callTool": case "telebee.pollInbound": case "telebee.trackInbound": case "telebee.replyLookup": return true;
    case "mcpHttp.op": return params.action === "callTool";
    case "http.garmin": return params.action !== "status" && params.action !== "disconnect";
    case "http.oura": return !["status", "disconnect", "clearCredentials", "reset", "saveToken", "test", "startOAuth", "checkState", "completeOAuth"].includes(String(params.action));
    case "http.elevenlabs": return true;
    default: return false;
  }
}

/** Only the submitting broker channel may consume a prepared request. A retry needs a new authorization. */
export class PreparedConnectorRequests {
  private requests = new Map<string, { method: string; params: Record<string, unknown>; expires: number; binding?: string; bytes: number; timer: NodeJS.Timeout }>();
  private bytes = 0;

  stage(method: unknown, params: unknown, binding?: string) {
    if (typeof method !== "string" || !isRecord(params)) throw new Error("Invalid connector request.");
    if (!isConnectorRequest(method, params)) throw new Error("Unsupported connector operation.");
    const now = Date.now();
    for (const [id, request] of this.requests) if (request.expires <= now) this.discard(id);
    const bytes = Buffer.byteLength(JSON.stringify(params));
    if (this.requests.size >= 64 || this.bytes + bytes > MAX_BROKER_FRAME_BYTES) throw new Error("Too many pending connector requests.");
    const id = randomUUID();
    // Retain only a broker-owned snapshot, including nested request fields.
    const timer = setTimeout(() => this.discard(id), 60_000).unref();
    this.requests.set(id, { method, binding, params: structuredClone(params), expires: now + 60_000, bytes, timer });
    this.bytes += bytes;
    return id;
  }

  consume(id: string, binding?: string) {
    const request = this.requests.get(id);
    this.discard(id);
    if (!request || request.binding !== binding || request.expires <= Date.now()) throw new Error("The connector request needs fresh authorization.");
    return request;
  }

  discard(id: string) {
    const request = this.requests.get(id);
    if (!request) return;
    clearTimeout(request.timer);
    this.bytes -= request.bytes;
    this.requests.delete(id);
  }
}
