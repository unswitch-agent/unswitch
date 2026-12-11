import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { en } from "../src/locales/en.ts";

async function waitFor(predicate, timeoutMs = 1500) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });
  }
  assert.ok(predicate(), "condition did not become true within timeout");
}

test("ConnectDialog forwards reinitiate on reconnect, shows connect-specific Composio dashboard copy, and offers Open Composio Connect on errors", async (t) => {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/connections", pretendToBeVisual: true });
  const { window } = dom;
  for (const key of [
    "window",
    "document",
    "HTMLElement",
    "HTMLFormElement",
    "HTMLInputElement",
    "Node",
    "NodeFilter",
    "MutationObserver",
    "CustomEvent",
    "Event",
    "getComputedStyle",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "localStorage",
    "sessionStorage",
  ]) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  }
  const openedTabs = [];
  window.open = () => {
    const tab = {
      opener: window,
      closed: false,
      location: { href: "" },
      close() {
        this.closed = true;
      },
    };
    openedTabs.push(tab);
    return tab;
  };
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  const { createRoot } = await import("react-dom/client");
  const { ConnectDialog } = await import("../src/features/connections/ConnectDialog.tsx");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");

  const connectCalls = [];
  let connectBehavior = "dashboard";
  t.mock.method(api, "connect", async (app, opts) => {
    connectCalls.push({ app, opts });
    if (connectBehavior === "dashboard") {
      return { redirectUrl: "https://connect.composio.dev", viaDashboard: true };
    }
    if (connectBehavior === "error") {
      throw new Error("No auth config found for toolkit notion");
    }
    return { redirectUrl: "https://connect.composio.dev/link/ln_reauth" };
  });

  const baseNotion = {
    app: "notion",
    name: "Notion",
    vendor: "Notion",
    connector: "composio",
    description: "Find and edit pages and database relations.",
    reviewActions: ["send", "share", "invite", "delete", "write"],
    state: "needs-setup",
    live: true,
    access: "ask",
    standing: [],
    notes: [],
  };

  t.mock.method(api, "syncConnections", async () => ({
    connections: [
      {
        ...baseNotion,
        state: "ready",
        account: "Notion account",
        accounts: [{ id: "ca_notion_1", composioId: "ca_notion_1", label: "Notion account", status: "active", connectedAt: 100 }],
      },
    ],
  }));

  useApp.getState().set({
    connections: [baseNotion],
    connectApp: "notion",
    connectAddAnother: false,
    runtime: {
      version: "0.1.0",
      piVersion: "0.0.0",
      location: "This computer",
      runtime: "running",
      sandbox: "os",
      sandboxEngine: "macos-seatbelt",
      sandboxDetail: "",
      isolation: { engine: "macos-seatbelt", state: "standalone", detail: "" },
      keyring: "file-fallback",
      composioConnected: true,
      dataDir: "/Users/alice/.unswitch",
    },
  });

  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    window.close();
  });

  await act(async () => root.render(createElement(ConnectDialog)));

  // 1. Connect mode falling back to Composio dashboard displays connect-specific copy (not "add another").
  const continueBtn = [...document.querySelectorAll("button")].find((b) =>
    b.textContent?.includes(en["connectDialog.continueTo"].replace("{vendor}", "Notion")),
  );
  assert.ok(continueBtn);
  await act(async () => continueBtn.click());

  await waitFor(() => document.querySelector("[role=dialog]")?.textContent?.includes("Connect Notion in Composio"));
  const waitingDialog = document.querySelector("[role=dialog]");
  assert.ok(waitingDialog.textContent.includes("Connect Notion in the Composio tab."));
  assert.equal(waitingDialog.textContent.includes("add another"), false);
  assert.equal(openedTabs[0]?.location.href, "https://connect.composio.dev/");
  assert.equal(connectCalls[0]?.opts?.reinitiate, false);

  // Clicking "I have finished" syncs and marks Notion ready.
  const finishedBtn = [...waitingDialog.querySelectorAll("button")].find((b) => b.textContent?.includes(en["connectDialog.finished"]));
  assert.ok(finishedBtn);
  await act(async () => finishedBtn.click());
  await waitFor(() => document.querySelector("[role=dialog]")?.textContent?.includes("Notion is ready"));

  // 2. Reconnect mode forwards reinitiate: true and shows Open Composio Connect escape hatch on error.
  connectBehavior = "error";
  await act(async () => {
    useApp.getState().set({ connectApp: null });
  });
  await act(async () => {
    useApp.getState().set({
      connections: [{ ...baseNotion, state: "needs-attention", attention: "Notion sign-in expired." }],
      connectApp: "notion",
      connectAddAnother: false,
    });
  });

  const reconnectContinue = [...document.querySelectorAll("button")].find((b) =>
    b.textContent?.includes(en["connectDialog.continueTo"].replace("{vendor}", "Notion")),
  );
  assert.ok(reconnectContinue);
  await act(async () => reconnectContinue.click());

  await waitFor(() => document.querySelector("[role=dialog]")?.textContent?.includes("No auth config found for toolkit notion"));
  assert.equal(connectCalls[1]?.opts?.reinitiate, true);
  const errorDialog = document.querySelector("[role=dialog]");
  assert.ok(
    errorDialog.querySelector('a[href="https://connect.composio.dev"]'),
    "error step must provide a direct Open Composio Connect link",
  );
});
