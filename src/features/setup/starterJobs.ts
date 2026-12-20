import type { SetupStarterJobId } from "@shared/types";
import type { useT } from "@/lib/i18n";

export function starterPrompt(id: SetupStarterJobId, sample: boolean, t: ReturnType<typeof useT>) {
  return sample ? t("starter.safe") + " " + t(`starter.${id}.sample`) : t(`starter.${id}.prompt`);
}
