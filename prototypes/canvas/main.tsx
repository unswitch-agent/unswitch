import "./style.css";
import "@unswitch/cards/styles.css";
import "@unswitch/cards/styles/unswitch.css";
import { Toasts } from "@/app/Toasts";
import { Tooltip } from "radix-ui";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { Dock } from "./dock.tsx";
import { useDock } from "./dock-store.ts";
import { installFixture } from "./fixture.ts";
import { canvasMeasure } from "./measure.ts";

installFixture();
// Lets the measurement script act the way an assistant tool would.
Object.assign(window, { canvasDock: useDock, canvasMeasure });

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <MemoryRouter>
      <Tooltip.Provider delayDuration={400}>
        <Dock />
        <Toasts />
      </Tooltip.Provider>
    </MemoryRouter>
  </StrictMode>,
);
