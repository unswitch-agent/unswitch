// Windows on ARM and Windows 10 give WSL no virtualization, so QEMU emulates the processor there. Everything takes
// several times as long, and no step may run out of time.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Hono } from "hono";
import { dispatchBrowser } from "../server/egress/dispatch.ts";
import { browserPace, checkBrowserHardwareAccel, getBrowserImageStatus } from "../server/guest/browser-launch.ts";
import { EncryptedVaultStore } from "../server/store/credentials.ts";
import type { ToolContext } from "../server/core/tools.ts";
import { LOCAL_USER } from "../server/store/db.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { pairTestBrowser } from "./helpers/signed-request.ts";

test("only an emulated processor gets more time", () => {
  assert.equal(browserPace("kvm"), 1);
  assert.equal(browserPace("hvf"), 1);
  assert.ok(browserPace("tcg") > 1);
  assert.ok(checkBrowserHardwareAccel({ platform: "linux", arch: "arm64" }).available, "Linux never needs virtualization");
});

test("the browser opens pages, fills in forms and clicks on an emulated processor", { timeout: 600_000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-emulated-"));
  const { ready, reason, hardwareAccel } = getBrowserImageStatus(dir);
  if (!ready || hardwareAccel.engine !== "tcg") {
    fs.rmSync(dir, { recursive: true, force: true });
    return t.skip("Needs the browser image and a computer without virtualization: " + (reason ?? hardwareAccel.engine));
  }
  const web = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><title>Sign in</title><form onsubmit="event.preventDefault(); said.textContent = 'Hello ' + user.value">
      <input id="user" aria-label="Username"><button type="button" onclick="said.textContent = 'Hello ' + user.value">Continue</button></form>
      <p id="said"></p>${"<section><h2>Row</h2><p>Some text to lay out.</p></section>".repeat(300)}
      <script>let sum = 0; for (let i = 0; i < 2e7; i++) sum += i % 7; document.title = "Ready " + (sum > 0);</script>`);
  });
  await new Promise<void>(resolve => web.listen(0, "127.0.0.1", resolve));
  const port = (web.address() as net.AddressInfo).port;
  const harness = startTestBroker({
    dataDir: dir, vault: new EncryptedVaultStore(dir, { requireOsKeyring: false }).markBrokerOwned(),
    browserHooks: { dispatchBrowser: (d, req, signal, authorize) =>
      dispatchBrowser(d, { ...req, url: `http://127.0.0.1:${port}/` }, signal, authorize, { loopbackForTest: true }) },
  });
  const { browserBridge } = await import("../plugins/browser/session-bridge.ts");
  t.after(async () => {
    await browserBridge.stopAll();
    harness.close();
    web.closeAllConnections();
    web.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await harness.client.call("web.initialize", { apps: ["gmail"] });
  const { registerBuiltInPlugins } = await import("../plugins/index.ts");
  registerBuiltInPlugins();
  const { browserTools } = await import("../plugins/browser/tools.ts");
  const gate = await import("../server/security/gate.ts");
  const { mountPluginRoutes } = await import("../server/core/plugins.ts");
  const { sessionRoutes } = await import("../server/routes/session.ts");
  const app = new Hono();
  app.use("/api/*", gate.sameOriginOnly);
  app.use("/api/*", gate.sessionOnly);
  app.route("/api", sessionRoutes);
  mountPluginRoutes(app);
  await pairTestBrowser(app, `http://127.0.0.1:${gate.PORT}`, harness.broker.mintPairingToken());

  const ctx: ToolContext = { userId: LOCAL_USER, chatId: "chat_emulated", chatTitle: "Emulated", projectId: null,
    memoryAllowed: true, privateDataRead: false, externalUntrustedRead: false };
  const tools = new Map(browserTools().map(spec => [spec.name, spec]));
  const run = async (name: string, args: Record<string, unknown> = {}) => {
    const started = Date.now();
    const { text } = await tools.get(name)!.run(args, ctx, new AbortController().signal);
    t.diagnostic(`${name}: ${((Date.now() - started) / 1000).toFixed(1)} s`);
    return text;
  };
  assert.match(await run("browser_open", { url: "https://portal.example.test/" }), /Title: Ready true/);
  const page = await run("browser_snapshot", { includeScreenshot: true });
  await run("browser_type", { ref: /(@e\d+) \[\w+\] Username/.exec(page)?.[1], text: "Alice" });
  await run("browser_click", { ref: /(@e\d+) \[button\] Continue/.exec(await run("browser_snapshot"))?.[1] });
  assert.match(await run("browser_snapshot"), /Hello Alice/);
  await run("browser_open", { url: "https://portal.example.test/again" });
  assert.equal(browserBridge.getSnapshotForChat(ctx.chatId)?.pace, browserPace("tcg"));
});
