// Views pinned as apps of their own: which there are, what their addresses mean, and what a browser is told to install.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { TILE_TYPES } from "@unswitch/cards/tiles";
import { ownPath, PIN_ICONS, PIN_VIEWS, pinBase, pinHome, pinIconPath, pinIn, pinManifest, pinManifestPath, SHARE_PATH } from "../shared/pins.ts";
import { isAppTab } from "../shared/start-layout.ts";
import { BUILT_IN_TILES } from "../shared/tiles.ts";
import { deviceOf, howToKeep, howToPin, signsInAgain } from "../src/features/pin/device.ts";
import { en } from "../src/locales/en.ts";

const TILE = "tile_0123456789abcdef";
const manifestAt = (path: string) => pinManifest(new URL(path, "http://localhost"));

describe("pinned views", () => {
  it("are every tab the app has", () => {
    const builtIn = Object.keys(BUILT_IN_TILES).map(id => id.slice("tile_".length));
    assert.deepEqual(PIN_VIEWS.filter(view => !isAppTab(view)).sort(), builtIn.sort(), "a view is a page or one of the app's own tiles");
    for (const type of TILE_TYPES) assert.ok(PIN_ICONS.some(icon => icon === type), `a saved tile of type ${type} has a picture`);
  });

  it("have pictures of the size the browser is promised", () => {
    for (const icon of PIN_ICONS) for (const path of [pinIconPath(icon), pinIconPath(icon, "full")]) {
      const png = readFileSync(new URL(`../public${path}`, import.meta.url));
      assert.deepEqual([png.toString("latin1", 1, 4), png.readUInt32BE(16), png.readUInt32BE(20)], ["PNG", 512, 512], path);
    }
  });

  it("know their own addresses, and leave every other address as it is", () => {
    for (const pin of [...PIN_VIEWS, TILE]) {
      assert.equal(pinIn(pinBase(pin)), pin);
      assert.equal(pinIn(`${pinBase(pin)}/chat/c1`), pin);
      assert.equal(ownPath(`${pinBase(pin)}${pinHome(pin)}`), pinHome(pin));
      assert.equal(ownPath(pinBase(pin)), "/");
    }
    for (const path of ["/", "/notes", "/app", "/app/", "/app/settings", "/app/notesy", "/app/tile_calendar", "/app/tile_0123", "/x/app/notes", "/app/../notes"]) {
      assert.equal(pinIn(path), undefined, path);
      assert.equal(ownPath(path), path);
    }
  });

  it("never share a scope, so that one installed does not hide another", () => {
    const scopes = [...PIN_VIEWS, TILE].map(pin => String(manifestAt(pinManifestPath({ pin, name: pin, icon: "list" }))?.scope));
    for (const one of scopes) for (const other of scopes) assert.ok(one === other || !one.startsWith(other), `${one} is inside ${other}`);
  });

  it("tell the browser their name, picture and first page", () => {
    const manifest = manifestAt(pinManifestPath({ pin: "calendar", name: "Calendário & mais", icon: "calendar" }));
    assert.ok(manifest);
    assert.deepEqual([manifest.id, manifest.start_url, manifest.scope, manifest.name, manifest.display], ["/app/calendar/", "/app/calendar/", "/app/calendar/", "Calendário & mais", "standalone"]);
    assert.deepEqual(manifest.icons, [
      { src: "/app-icons/calendar.png", purpose: "any", sizes: "512x512", type: "image/png" },
      { src: "/app-icons/calendar-full.png", purpose: "maskable", sizes: "512x512", type: "image/png" },
    ]);
    assert.match(JSON.stringify(manifestAt(pinManifestPath({ pin: TILE, name: "Garden", icon: "chart" }))), /app-icons\/chart\.png/);
  });

  it("put only Start in the share menu of a phone, and only when it is asked to", () => {
    const start = (share?: boolean) => manifestAt(pinManifestPath({ pin: "start", name: "Unswitch", icon: "start", share }));
    assert.equal(start()?.share_target, undefined);
    assert.ok(start()?.launch_handler);
    const shared = start(true);
    assert.deepEqual(shared?.share_target, {
      action: "/app/start/shared", method: "POST", enctype: "multipart/form-data",
      params: { title: "title", text: "text", url: "url", files: [{ name: "files", accept: ["*/*"] }] },
    });
    assert.equal(shared?.launch_handler, undefined, "it would show the open window and lose what was shared");
    assert.equal(shared?.id, start()?.id, "it stays the same app, so one that is installed is updated");
    assert.ok(SHARE_PATH.startsWith(String(shared?.scope)));
    const calendar = manifestAt("/app/calendar/manifest.webmanifest?name=Calendar&icon=calendar&share=1");
    assert.deepEqual([calendar?.share_target, !!calendar?.launch_handler], [undefined, true]);
    assert.ok(!pinManifestPath({ pin: "calendar", name: "Calendar", icon: "calendar", share: true }).includes("share"));
  });

  it("take nothing from the address but a short name and a picture there is", () => {
    const odd = manifestAt(`/app/notes/manifest.webmanifest?icon=../../x&name=${encodeURIComponent("a\u0000\u202e\nb".padEnd(200, "c"))}`);
    assert.ok(odd);
    assert.equal(String(odd.name).length, 60);
    assert.match(String(odd.name), /^a bc+$/);
    assert.match(JSON.stringify(odd.icons), /app-icons\/notes\.png/, "a view of the app has its own picture");
    assert.match(JSON.stringify(manifestAt(`/app/${TILE}/manifest.webmanifest?icon=https://example.test/x.png`)?.icons), /app-icons\/list\.png/);
    assert.equal(manifestAt("/app/notes/manifest.webmanifest")?.name, "Unswitch");
    for (const path of ["/app/other/manifest.webmanifest", "/app/notes/x/manifest.webmanifest", "/app/notes/", "/manifest.webmanifest"]) assert.equal(manifestAt(path), undefined, path);
  });
});

describe("how a device pins", () => {
  const APPLE = "AppleWebKit/605.1.15 (KHTML, like Gecko)", CHROMIUM = "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0";
  const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", WINDOWS = "Mozilla/5.0 (Windows NT 10.0; Win64; x64)", LINUX = "Mozilla/5.0 (X11; Linux x86_64)";
  const PHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X)";
  for (const [what, userAgent, maxTouchPoints, how, keep, again] of [
    ["Safari on a Mac", `${MAC} ${APPLE} Version/26.1 Safari/605.1.15`, 0, "pin.how.safari", undefined, true],
    ["Chrome on a Mac", `${MAC} ${CHROMIUM} Safari/537.36`, 0, "pin.how.chrome", "pin.keep.mac", false],
    ["Firefox on a Mac", `${MAC} Gecko/20100101 Firefox/146.0`, 0, undefined, undefined, false],
    ["Edge on Windows", `${WINDOWS} ${CHROMIUM} Safari/537.36 Edg/159.0.0.0`, 10, "pin.how.edge", "pin.keep.windows", false],
    ["Firefox on Windows", `${WINDOWS} Gecko/20100101 Firefox/146.0`, 0, "pin.how.firefox", undefined, false],
    ["Chrome on Linux", `${LINUX} ${CHROMIUM} Safari/537.36`, 0, "pin.how.chrome", "pin.keep.linux", false],
    ["Firefox on Linux", `${LINUX} Gecko/20100101 Firefox/146.0`, 0, undefined, undefined, false],
    ["an iPhone", `${PHONE} ${APPLE} Version/26.1 Mobile/15E148 Safari/604.1`, 5, "pin.how.ios", undefined, true],
    ["Chrome on an iPhone", `${PHONE} ${APPLE} CriOS/159.0.0.0 Mobile/15E148 Safari/604.1`, 5, "pin.how.ios", undefined, true],
    ["an iPad, which says that it is a Mac", `${MAC} ${APPLE} Version/26.1 Safari/605.1.15`, 5, "pin.how.ios", undefined, true],
    ["Android", `Mozilla/5.0 (Linux; Android 16; Pixel 10) ${CHROMIUM} Mobile Safari/537.36`, 5, "pin.how.android", undefined, false],
  ] as const) {
    it(`knows ${what}`, () => {
      const device = deviceOf({ userAgent, maxTouchPoints });
      assert.deepEqual([howToPin(device), howToKeep(device) && howToPin(device) && howToKeep(device), signsInAgain(device)], [how, keep, again]);
      for (const key of [how, keep]) if (key) assert.ok(en[key]);
    });
  }
});
