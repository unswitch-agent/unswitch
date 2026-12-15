import { type BrokerClient, _setBrokerClientForTest } from "../../server/broker/client.ts";
import type { ToolContext } from "../../server/core/tools.ts";
import type { WebReply } from "../../server/egress/dispatch.ts";

export const webContext: ToolContext = { userId: "local", chatId: "test", chatTitle: "", projectId: null, memoryAllowed: false, egressPermit: "fixture" };

/** Replace only the gateway response. The real tool must handle the redirect without sending another request to it. */
export function redirectGateway(location: string) {
  return webGateway({ status: 307, location, bodyBase64: "", contentType: "" });
}

export function webGateway(response: WebReply) {
  const urls: string[] = [];
  const previous = _setBrokerClientForTest({ call: async (method: string, params: { url: string; id: string }) => {
    if (method !== "web.send" || params.id !== webContext.egressPermit) throw new Error("Unexpected transport");
    urls.push(params.url);
    return response;
  } } as BrokerClient);
  return { urls, close: () => _setBrokerClientForTest(previous) };
}
