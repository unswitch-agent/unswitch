import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { Hono } from "hono";
import { BROWSER_TAB_CRASHED } from "../shared/browser-navigation.ts";
import { closeCrashedBrowser } from "../server/broker/browser-actions.ts";
import { dispatchBrowser } from "../server/egress/dispatch.ts";
import { browserPace, getBrowserImageStatus } from "../server/guest/browser-launch.ts";
import { EncryptedVaultStore } from "../server/store/credentials.ts";
import type { ToolContext } from "../server/core/tools.ts";
import { LOCAL_USER } from "../server/store/db.ts";
import { browserRunFixture, origin } from "./helpers/browser-run.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { pairTestBrowser } from "./helpers/signed-request.ts";

test("only Chromium's own crash report closes the session", async () => {
  let stops = 0;
  const stop = async () => { stops++; };
  for (const message of ["locator.click: Target crashed\nCall log:", "page.goto: Page crashed"]) {
    await assert.rejects(closeCrashedBrowser(new Error(message), stop), { message: BROWSER_TAB_CRASHED });
  }
  assert.equal(stops, 2);
  // The page controls later lines of a Playwright error, including element text.
  for (const message of ["Browser action timed out.", "locator.click: Timeout\n <button>Page crashed</button>"]) {
    await assert.rejects(closeCrashedBrowser(new Error(message), stop), { message });
  }
  assert.equal(stops, 2);
});

test("a crash in any page tool forgets the session, and other errors keep it", async t => {
  const f = await browserRunFixture(t);
  const { browserBridge, forgetsCrashedSession } = await import("../plugins/browser/session-bridge.ts");
  const { browserTools } = await import("../plugins/browser/tools.ts");
  const spec = browserTools().find(tool => tool.name === "browser_click");
  assert.ok(spec);
  const ctx: ToolContext = { userId: LOCAL_USER, chatId: f.chat.id, chatTitle: "", projectId: null, memoryAllowed: false };
  const fails = (message: string) => assert.rejects(async () =>
    forgetsCrashedSession({ ...spec, run: async () => { throw new Error(message); } }).run({}, ctx), { message });
  await fails("Browser action timed out.");
  assert.ok(browserBridge.getSnapshotForChat(f.chat.id));
  await fails(BROWSER_TAB_CRASHED);
  assert.equal(browserBridge.getSnapshotForChat(f.chat.id), undefined);
});

test("a chat opens the browser again after it stopped by itself, with nothing kept from before", { timeout: 20_000 }, async t => {
  const { browserBridge } = await import("../plugins/browser/session-bridge.ts");
  const f = await browserRunFixture(t, { paired: true });
  const open = ["browser_open", { url: origin + "/next" }] as const;
  const click = ["browser_click", { ref: "@e1" }] as const;
  await f.perform(click, { via: "click", browserSession: { actions: true } });
  await f.perform(click);
  const old = browserBridge.getSnapshotForChat(f.chat.id)!;
  assert.equal(old.sessionActions, true);

  // An idle stop with no panel open tells only the panel, so nobody.
  await f.broker.client.call("browser.stop", { scopeId: old.scopeId });
  assert.ok(!(await (await f.review(click)).execute()).text.includes("Clicked"));
  const card = await f.perform(open, { via: "click" });
  assert.equal(card?.browserSession?.scopeId, null, "the card is about a new session");
  const now = browserBridge.getSnapshotForChat(f.chat.id)!;
  assert.notEqual(now.scopeId, old.scopeId);
  assert.ok(!now.sessionActions, "the earlier session choice is gone");
  assert.match(String(await (await f.review(click)).outcome), /browser_snapshot/, "earlier references are gone");
  await f.perform(["browser_snapshot", {}]);
  const again = await f.review(click);
  assert.ok(again.card, "a click asks again");
  assert.ok(await again.choose({ decision: "deny", via: "click" }));
});

test("an approval given before the browser stopped does not open the next one", { timeout: 20_000 }, async t => {
  const f = await browserRunFixture(t, { paired: true });
  const step = await f.review(["browser_open", { url: origin + "/next" }]);
  assert.ok(await step.choose({ decision: "approve", via: "click" }));
  await f.broker.client.call("browser.stop", {});
  const count = f.commands.length;
  assert.ok((await step.execute()).isError);
  assert.equal(f.commands.length, count);
  await f.perform(["browser_open", { url: origin + "/next" }], { via: "click" });
});

test("the panel is told when the browser stops, and its stream ends with the session", { timeout: 20_000 }, async t => {
  const { browserBridge } = await import("../plugins/browser/session-bridge.ts");
  const f = await browserRunFixture(t, { paired: true });
  const stream = async () => {
    const { scopeId } = browserBridge.getSnapshotForChat(f.chat.id)!;
    const res = await f.send("plugins/browser/stream", { scopeId });
    assert.equal(res.status, 200);
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    let text = "";
    while (!text.includes("event: state")) text += (await reader.read()).value ?? assert.fail("The stream ended early");
    const rest = async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return text;
        text += value;
      }
    };
    return { rest, scopeId };
  };
  const first = await stream();
  await f.broker.client.call("browser.stop", { scopeId: first.scopeId });
  assert.match(await first.rest(), /event: stopped\ndata: .*scopeId/);
  assert.equal(browserBridge.getSnapshotForChat(f.chat.id), undefined);

  await f.open(origin);
  const second = await stream();
  assert.equal((await f.send("session/logout", {})).status, 200);
  const ended = await Promise.race([second.rest().then(() => true), setTimeout(5_000, false)]);
  assert.ok(ended, "signing out closes the stream at once");
});

test("heavy pages keep working, and a crashed tab closes cleanly and opens again", { timeout: 90_000 * browserPace() }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-tab-crash-"));
  if (!getBrowserImageStatus(dir).ready) {
    fs.rmSync(dir, { recursive: true, force: true });
    return t.skip("Browser guest image unavailable");
  }
  const web = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><title>Memory</title><p id="used">used 0</p><script>
      const kept = [];
      const grow = mb => { for (let i = 0; i < mb; i++) kept.push(new Array(131072).fill(kept.length + 0.5)); used.textContent = "used " + kept.length; };
      const slowly = mb => { if (mb) { grow(50); setTimeout(slowly, 0, mb - 50); } };
      const draw = left => {
        const canvas = document.createElement("canvas");
        canvas.width = 2400; canvas.height = 1600; canvas.style.width = "40px";
        canvas.getContext("2d").fillRect(0, 0, 2400, 1600);
        document.body.append(canvas);
        used.textContent = "drawn " + (31 - left);
        if (left > 1) setTimeout(draw, 50, left - 1);
      };
      </script><button type="button" onclick="draw(30)">Drawings</button><button type="button" onclick="slowly(1200)">Category</button><button type="button" onclick="grow(1e6)">Exhaust</button>`);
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

  const ctx: ToolContext = { userId: LOCAL_USER, chatId: "chat_tab_crash", chatTitle: "Tab crash", projectId: null,
    memoryAllowed: true, privateDataRead: false, externalUntrustedRead: false };
  const tools = new Map(browserTools().map(spec => [spec.name, spec]));
  const run = async (name: string, args: Record<string, unknown> = {}) =>
    (await tools.get(name)!.run(args, ctx, new AbortController().signal)).text;
  const click = async (label: string) => {
    const ref = new RegExp(`(@e\\d+) \\[button\\] ${label}`).exec(await run("browser_snapshot"))?.[1];
    return run("browser_click", { ref });
  };

  const shows = async (text: string) => {
    let page = "";
    for (let tries = 0; tries < 60 && !page.includes(text); tries++) {
      if (tries) await setTimeout(500);
      page = await run("browser_snapshot", { includeScreenshot: true });
    }
    assert.ok(page.includes(text), page);
  };

  await run("browser_open", { url: "https://portal.example.test/" });
  // About 460 MB of graphics crashed the tab when /dev/shm held 256 MB, with 3 GB of memory free.
  await click("Drawings");
  await shows("drawn 30");
  await run("browser_open", { url: "https://portal.example.test/" });
  // This size crashed the tab in the earlier 2 GB VM.
  if (os.totalmem() >= 15 * 1024 ** 3) {
    await click("Category");
    await shows("used 1200");
  }
  await assert.rejects(click("Exhaust"), { message: BROWSER_TAB_CRASHED });
  assert.equal(browserBridge.getSnapshotForChat(ctx.chatId), undefined);
  await run("browser_open", { url: "https://portal.example.test/" });
  assert.match(await run("browser_snapshot"), /used 0/);
});
