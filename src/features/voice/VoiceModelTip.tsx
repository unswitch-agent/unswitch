import { Button } from "@/design/ui";
import type { VoiceModelTip as Tip } from "./useVoiceModel";

/** Suggests a quicker model as voice starts. Talking goes on whether or not it is answered. */
export function VoiceModelTip({ text, yes, no, onYes, onNo }: Tip) {
  return (
    <div data-voice-tip className="flex flex-wrap items-center gap-x-3 gap-y-2 text-left text-sm">
      <p className="min-w-0 flex-1 basis-60 text-ink-2">{text}</p>
      <span className="flex flex-wrap gap-2">
        <Button size="sm" variant="primary" onClick={onYes}>{yes}</Button>
        <Button size="sm" variant="ghost" onClick={onNo}>{no}</Button>
      </span>
    </div>
  );
}
