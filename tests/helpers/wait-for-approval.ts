import type { RunSession } from "../../server/engine/session.ts";

// Subscribe to the real approval boundary. onUserWait also reports an
// existing waiter synchronously. A silent delivery must finish first.
export async function waitsForApproval(session: RunSession, operation: Promise<unknown>) {
  let unsubscribe: (() => void) | undefined;
  const promise = new Promise<boolean>(resolve => {
    unsubscribe = session.onUserWait(waiting => { if (waiting) resolve(true); });
  });
  try {
    return await Promise.race([promise, operation.then(() => false)]);
  } finally {
    unsubscribe?.();
  }
}
