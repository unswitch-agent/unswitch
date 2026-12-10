import { Button, Spinner } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { CheckCircle2, Keyboard } from "lucide-react";
import type { FastForwardHotkey } from "../settings";

export function HotkeyTestActionButton({
  hotkey,
  testingHotkey,
  startingTest,
  disabled,
  onStart,
  onCancel,
}: {
  hotkey: FastForwardHotkey;
  testingHotkey: boolean;
  startingTest: boolean;
  disabled?: boolean;
  onStart: () => void;
  onCancel: () => void;
}) {
  const t = useT();
  if (hotkey === "off") return null;
  if (testingHotkey) {
    return (
      <Button size="sm" variant="ghost" onClick={onCancel}>
        {t("fastforward.cancelTest")}
      </Button>
    );
  }
  return (
    <Button
      size="sm"
      variant="secondary"
      loading={startingTest}
      disabled={disabled}
      icon={<Keyboard className="size-3.5" />}
      onClick={onStart}
    >
      {t("fastforward.testHotkeyBtn")}
    </Button>
  );
}

export function HotkeyTestStatusBanner({
  hotkey,
  testingHotkey,
  hotkeyTestResult,
}: {
  hotkey: FastForwardHotkey;
  testingHotkey: boolean;
  hotkeyTestResult: { hotkey: string; mode: string; at: number } | null;
}) {
  const t = useT();
  if (testingHotkey) {
    return (
      <p role="status" className="flex items-center gap-2 rounded-lg bg-accent-soft px-2.5 py-1.5 text-xs font-medium text-accent">
        <Spinner className="size-3.5 text-accent" />
        {hotkey === "alt-shift-f" ? t("fastforward.testHotkeyPromptAltShiftF") : t("fastforward.testHotkeyPromptRightOption")}
      </p>
    );
  }
  if (hotkeyTestResult) {
    return (
      <p role="status" className="flex items-center gap-1.5 rounded-lg bg-ok-soft px-2.5 py-1.5 text-xs font-medium text-ok">
        <CheckCircle2 className="size-3.5 shrink-0" aria-hidden />
        {t("fastforward.testHotkeyDetected")}
      </p>
    );
  }
  return null;
}
