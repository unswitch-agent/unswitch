// How long a page keeps asking whether a sign-in in the browser is done.
import assert from "node:assert/strict";
import { it } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as el } from "react";
import { SIGN_IN_WAIT_MS } from "../shared/sign-in.ts";

it("a page asks often at first, then less, and gives up only after the sign-in itself has ended", async t => {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost/connections" });
  for (const key of ["window", "document"]) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  // The page's own timers are those of its window.
  window.setInterval = (...args) => setInterval(...args);
  window.clearInterval = timer => clearInterval(timer);
  const { createRoot } = await import("react-dom/client");
  const { useOAuthPolling } = await import("../src/features/connections/useOAuthPolling.ts");
  let asked = 0, gaveUp = 0;
  const Page = () => useOAuthPolling({ active: true, pollOnFocus: true, onPoll: () => { asked++; }, onTimeout: () => { gaveUp++; } });
  const root = createRoot(window.document.querySelector("#root"));
  await act(async () => root.render(el(Page)));
  t.after(async () => { await act(async () => root.unmount()); window.close(); });
  /** The questions asked while this many minutes pass. */
  const during = minutes => {
    const before = asked;
    for (let second = 0; second < minutes * 60; second++) t.mock.timers.tick(1000);
    return asked - before;
  };

  assert.equal(during(6), 120, "every 3 seconds");
  assert.equal(during(5), 20, "every 15 seconds");
  window.dispatchEvent(new window.Event("focus"));
  assert.equal(during(0), 0);
  assert.equal(asked, 141, "coming back asks at once");

  during(SIGN_IN_WAIT_MS / 60_000 - 11);
  assert.equal(gaveUp, 0, "the sign-in can still finish");
  during(2);
  assert.equal(gaveUp, 1);
  assert.equal(during(5), 0);
  assert.equal(gaveUp, 1);
});
