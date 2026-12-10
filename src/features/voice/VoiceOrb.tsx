import { cn } from "@/design/ui";
import { Mic, MicOff } from "lucide-react";

export type Phase = "ready" | "listening" | "thinking" | "speaking" | "waiting" | "muted";

export function VoiceOrb({
  phase,
  level,
  onPress,
  pressLabel,
  compact = false,
}: {
  phase: Phase;
  level: number;
  onPress?: () => void;
  pressLabel?: string;
  compact?: boolean;
}) {
  const muted = phase === "muted";
  const body = (
    <>
      {phase === "listening" &&
        !compact &&
        [0, 1, 2].map((i) => (
          <span key={i} className="absolute inset-6 rounded-full border border-accent" style={{ animation: `ring 2.4s ${i * 0.8}s ease-out infinite` }} />
        ))}
      {/* Follows how loud the microphone input is, so it is clear the app can hear. */}
      {(phase === "listening" || phase === "ready") && (
        <span
          className={cn("absolute rounded-full bg-accent-soft transition-transform duration-100 ease-out", compact ? "inset-0.5" : "inset-8")}
          style={{ transform: `scale(${1 + Math.min(1, level) * (compact ? 0.25 : 0.55)})`, opacity: 0.9 }}
        />
      )}
      <div
        className={cn("relative grid place-items-center rounded-full shadow-float transition-transform duration-500", compact ? "size-9" : "size-[62%]")}
        style={{
          background: "radial-gradient(circle at 32% 28%, color-mix(in oklab, var(--accent) 55%, var(--surface)), var(--accent) 70%)",
          animation: phase === "thinking" ? "orb 1.1s ease-in-out infinite" : phase === "ready" ? "orb 4s ease-in-out infinite" : undefined,
          transform: phase === "listening" ? "scale(1.06)" : undefined,
          opacity: muted ? 0.55 : 1,
        }}
      >
        {phase === "speaking" ? (
          <div className={cn("flex items-center", compact ? "h-4 gap-0.5" : "h-10 gap-1.5")}>
            {[0.9, 1.4, 1.1, 1.6, 1.0].map((d, i) => (
              <span
                key={i}
                className={cn("h-full origin-center rounded-full bg-accent-ink", compact ? "w-0.5" : "w-1.5")}
                style={{ animation: `bar ${d * 0.55}s ${i * 0.07}s ease-in-out infinite` }}
              />
            ))}
          </div>
        ) : muted ? (
          <MicOff className={cn(compact ? "size-4" : "size-8", "text-accent-ink")} />
        ) : (
          <Mic className={cn(compact ? "size-4" : "size-8", "text-accent-ink")} />
        )}
      </div>
    </>
  );

  const frame = compact ? "relative grid size-11 shrink-0 place-items-center" : "relative grid size-44 place-items-center sm:size-52";
  return onPress ? (
    <button type="button" onClick={onPress} aria-label={pressLabel} className={cn(frame, "rounded-full")}>
      {body}
    </button>
  ) : (
    <div className={frame} aria-hidden>
      {body}
    </div>
  );
}
