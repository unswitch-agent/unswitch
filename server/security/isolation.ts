// What this runtime process knows about its own confinement.
//
// The runtime cannot judge this for itself: a process inside a sandbox and one outside look the
// same from within. The broker starts the sandbox and checks it, then says what it did. Until the
// broker has been asked, or when there is no broker, the honest answer is "standalone".

import type { ProcessIsolation } from "../../shared/types.ts";

let current: ProcessIsolation = {
  engine: "none",
  state: "standalone",
  detail: "Started without the vault broker, so this process is not inside the runtime sandbox.",
};

export function processIsolation(): ProcessIsolation {
  return current;
}

export function setProcessIsolation(next: ProcessIsolation): void {
  current = next;
}
