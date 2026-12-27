import { isLoopbackHost } from "@shared/http-target";

/** Whether this browser runs on the computer that runs Unswitch, and not on a paired phone or another computer. */
export const isOnHost = () => typeof window !== "undefined" && isLoopbackHost(window.location.hostname);
