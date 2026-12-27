import { checkNote, NoteRefused } from "../../server/memory/guard.ts";

/** Whether a note the model wrote is neutral and grounded in the person's own words. */
export function acceptable(text: string, ownWords?: string): boolean {
  try {
    const checked = checkNote(text, { by: "model", ownWords: ownWords ?? "" });
    return !checked.steering && (ownWords === undefined || checked.grounded);
  } catch (error) {
    if (error instanceof NoteRefused) return false;
    throw error;
  }
}
