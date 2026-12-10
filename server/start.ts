// Process-isolated runtime entrypoint: starts the Vault Broker & Sandbox Supervisor outside
// the OS sandbox, then launches `server/index.ts` inside macOS Seatbelt / Linux Bubblewrap.

import { sanitizeLaunchEnvironment } from "./security/launch-environment.mjs";

const ignored = sanitizeLaunchEnvironment(process.env, process.platform);
if (ignored.length) console.warn("[credentials] Ignored " + ignored.join(", ") + ". Add provider keys in Unswitch.");
await import("./env.ts");
const { runBrokerSupervisor } = await import("./broker/main.ts");
await runBrokerSupervisor();
