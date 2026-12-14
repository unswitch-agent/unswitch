import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import net from "node:net";
import { test } from "node:test";
import type { SignalAccount } from "../plugins/signal/types.ts";
import { withProviderDispatch } from "../server/broker/client.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { deferred } from "./helpers/deferred.ts";

test("Signal uses the broker's confined HTTP worker for account discovery and closes the live stream after replay",
  { skip: !["darwin", "linux"].includes(process.platform), timeout: 30_000 }, async t => {
    const account = { number: "+12025550101", aci: "00000000-0000-4000-8000-000000000001" };
    const closed = deferred();
    const methods: string[] = [];
    const server = http.createServer(async (req, res) => {
      assert.equal(req.headers.host, "127.0.0.1:8080");
      if (req.method === "POST") {
        assert.equal(req.url, "/api/v1/rpc");
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        const { method, id } = JSON.parse(Buffer.concat(chunks).toString());
        methods.push(method);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id, result: method === "version" ? { version: "0.14.11" } : [account] }));
        return;
      }
      assert.equal(req.method, "GET");
      assert.equal(req.url, "/api/v1/events?account=" + account.aci);
      assert.equal(req.headers["last-event-id"], "0-1");
      const envelope = {
        sourceUuid: "00000000-0000-4000-8000-000000000002",
        dataMessage: { message: "Appointment confirmed", timestamp: 1796000000000, viewOnce: false, expiresInSeconds: 0 },
      };
      res.once("close", () => closed.resolve());
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("id:1795000000000-1\nevent:receive\ndata:" + JSON.stringify({ account: account.number, envelope }) + "\n\n:\n");
      // As in signal-cli, the HTTP response never ends on its own.
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => { server.closeAllConnections(); server.close(); });
    const address = server.address();
    assert.ok(address && typeof address === "object");
    // Use only our synthetic server, never a real daemon running on the developer's computer.
    const connect = net.createConnection;
    t.mock.method(net, "createConnection", (options: net.TcpNetConnectOpts) => {
      assert.deepEqual(options, { host: "127.0.0.1", port: 8080 });
      return connect({ host: address.address, port: address.port });
    });
    const harness = startTestBroker();
    t.after(harness.close);
    const { client } = harness;
    await client.call("web.initialize", { apps: [] });
    const [linked] = await client.call<SignalAccount[]>("http.signalAccounts", {});
    const params = { name: "read_messages", accountId: linked.id, args: {} };
    await assert.rejects(client.call("http.signalRead", params));
    let checks = 0;
    const result = await withProviderDispatch(() => { checks++; }, t.signal, () => client.call<string>("http.signalRead", params));
    assert.match(result, /Appointment confirmed/);
    assert.ok(checks >= 3);
    assert.deepEqual(methods, ["version", "listAccounts", "version", "listAccounts"]);
    await closed.promise;
  });
