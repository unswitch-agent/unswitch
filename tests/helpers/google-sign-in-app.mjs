import { createElement as el } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { Tooltip } from "radix-ui";
import { applyServerEvent } from "../../src/lib/events.ts";
import { useApp } from "../../src/lib/store.ts";
import { ConnectionsPage } from "../../src/features/connections/ConnectionsPage.tsx";
import { ConnectDialog } from "../../src/features/connections/ConnectDialog.tsx";

export function renderConnections(seed) {
  const root = createRoot(document.querySelector("#root"));
  useApp.getState().set({ ...seed, connectApp: null, connectAddAnother: false });
  root.render(el(MemoryRouter, {}, el(Tooltip.Provider, {}, el(ConnectionsPage), el(ConnectDialog))));
  const deliver = event => applyServerEvent(event, useApp.setState, useApp.getState);
  return { root, useApp, deliver };
}
