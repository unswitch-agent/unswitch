import "./design/tokens.css";
import "@unswitch/cards/styles.css";
import "@unswitch/cards/styles/unswitch.css";
import "./features/voice/voice-bar.css";
import "./features/scene/surfaces.css";
import "./app/plugins";
import { Tooltip } from "radix-ui";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
import { App } from "./app/App";
import { BASE } from "./lib/pinned";
import { installPreloadRecovery } from "./lib/recovery";

installPreloadRecovery();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <BrowserRouter basename={BASE || "/"}>
      <Tooltip.Provider delayDuration={400} skipDelayDuration={200}>
        <App />
      </Tooltip.Provider>
    </BrowserRouter>
  </StrictMode>,
);
