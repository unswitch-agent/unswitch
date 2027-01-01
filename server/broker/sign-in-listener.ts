// Where the browser comes back to after a sign-in on this computer: a port that is open only until then.
import { randomInt } from "node:crypto";
import { OAuthCallbackServer } from "@earendil-works/pi-mcp/oauth";
import { detectHostPlatform } from "../../shared/host-platform.ts";
import { SIGN_IN_WAIT_MS } from "../../shared/sign-in.ts";

/** Windows keeps ports for itself from here up. WSL cannot open those for the browser, and does not say so. */
const WINDOWS_OWN_PORTS = 49_152;
/** Linux hands out ports from 32768 up, partly the same ones. So for a browser on Windows, one from below both is taken. */
const PORTS_FOR_WINDOWS = [20_000, 28_000] as const;
const TRIES = 20;

const taken = (error: unknown) => ["EADDRINUSE", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "");

/** Opens a port that the browser of this computer can reach. `preferred` is tried first, where that is possible. */
export async function onReachablePort<T>(listen: (port: number) => Promise<T>, preferred?: number): Promise<T> {
  const windows = detectHostPlatform() === "win32";
  if (preferred && !(windows && preferred >= WINDOWS_OWN_PORTS)) {
    try { return await listen(preferred); } catch (error) { if (!taken(error)) throw error; }
  }
  for (let tries = windows ? TRIES : 0; tries > 0; tries--) {
    try { return await listen(randomInt(...PORTS_FOR_WINDOWS)); } catch (error) { if (!taken(error)) throw error; }
  }
  return listen(0);
}

type Options = Omit<NonNullable<Parameters<typeof OAuthCallbackServer.listen>[0]>, "host" | "port" | "timeoutMs">;

/** The library would stop waiting after five minutes. */
export const openSignInPort = (options: Options, port: number) =>
  OAuthCallbackServer.listen({ ...options, host: "127.0.0.1", port, timeoutMs: SIGN_IN_WAIT_MS });

export const listenForSignIn = (options: Options, preferred?: number) =>
  onReachablePort(port => openSignInPort(options, port), preferred);

/** A finished sign-in is saved at once. If that never happens, its tokens are forgotten after this. */
const KEPT_MS = 5 * 60_000;
export const untilSaved = (deadline: AbortSignal) => AbortSignal.any([deadline, AbortSignal.timeout(KEPT_MS)]);

/** Ends with any of `signals`, or when the sign-in takes too long. */
export const signInDeadline = (...signals: AbortSignal[]) => AbortSignal.any([...signals, AbortSignal.timeout(SIGN_IN_WAIT_MS)]);
