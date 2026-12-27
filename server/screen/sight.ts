// What the assistant is told about the page someone talks to: which of the app's own controls are on it. The names come from
// the app's texts, so nothing anyone wrote in a message, an event or a file is among them. See docs/memory-and-voice.md.
import type { ScreenControl, ScreenSight } from "../../shared/screen.ts";

function describe({ name, kind, on, group, options, many }: ScreenControl): string {
  const about = [kind, on === undefined ? "" : on ? "on" : "off", group ? `in “${group}”` : "", many ? "one in every row, so say which row with in" : "", options?.length ? `one of ${options.join(", ")}` : ""];
  return `- ${name} (${about.filter(Boolean).join("; ")})`;
}

export function describeSight({ page, controls }: Partial<ScreenSight>): string | undefined {
  if (!controls?.length) return page && `The page that is open: ${page}.`;
  return [
    `${page ? `The page that is open: ${page}. ` : ""}The app's own controls on it now, by name. Use them with press and fill of the screen tool. “…” stands for a name you can't see here, such as whose message it is. What none of them does, do with your other tools.`,
    ...controls.map(describe),
  ].join("\n");
}
