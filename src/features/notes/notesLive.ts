// Shows what another program changes in the notes, such as Obsidian, while the notes are on screen. The app may not watch the
// folder itself, because only its confined file helper can open it. So it compares a short value every few seconds, and rests
// longer when a look takes long. Everything that shows notes already reads them again when `notesVersion` changes.
import { useEffect } from "react";
import { api } from "@/lib/api";
import { useApp } from "@/lib/store";

const SOONEST = 2_000, LATEST = 20_000;
/** A look may take up to a thirtieth of the time. */
const REST = 30;

let shown = 0;
let looking = false;
let last: string | undefined;
let timer: number | undefined;
/** What the look that raised `notesVersion` to this number saw. */
let found: { version: number; fingerprint: string } | undefined;
/** The fingerprint behind this `notesVersion`, or undefined when an event raised it. Whoever already shows that needn't read again. */
export const foundAt = (version: number) => found?.version === version ? found.fingerprint : undefined;

async function look() {
  window.clearTimeout(timer);
  if (looking || !shown || document.hidden) return;
  looking = true;
  const began = performance.now();
  // A look that fails says nothing about the notes. The next one may work.
  const now = await api.notesFingerprint().then(({ fingerprint }) => fingerprint, () => undefined);
  looking = false;
  if (!shown) return;
  if (now !== undefined) {
    if (last !== undefined && last !== now) {
      found = { version: useApp.getState().notesVersion + 1, fingerprint: now };
      useApp.setState({ notesVersion: found.version });
    }
    last = now;
  }
  timer = window.setTimeout(() => void look(), Math.min(LATEST, Math.max(SOONEST, (performance.now() - began) * REST)));
}
const seen = () => void look();

/** For everything that shows notes or what is in them. However many there are, there is one look at a time. */
export function useNotesLive(enabled = true) {
  useEffect(() => {
    if (!enabled) return;
    if (!shown++) document.addEventListener("visibilitychange", seen);
    seen();
    return () => {
      if (--shown) return;
      document.removeEventListener("visibilitychange", seen);
      window.clearTimeout(timer);
      last = undefined;
    };
  }, [enabled]);
}
