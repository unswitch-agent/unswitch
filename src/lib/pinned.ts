// Which pinned view this window is, if any. See shared/pins.ts.
import { useHref } from "react-router";
import { pinBase, pinIn } from "../../shared/pins.ts";

const opened = typeof window === "undefined" ? undefined : pinIn(window.location.pathname);

/** What every address in this window begins with. Read once, because the pin dialog borrows the address bar while it is open. */
export const BASE = opened ? pinBase(opened) : "";

/** The view this window was pinned as. It is the same for as long as the window is open. */
export const usePin = (): string | undefined => pinIn(useHref("/"));
